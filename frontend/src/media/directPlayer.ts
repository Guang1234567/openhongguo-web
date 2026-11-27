// Client-side direct CDN CENC-AES-CTR -> MSE player engine.
// Fetches encrypted MP4 ranges directly from upstream CDN (CORS *), decrypts in browser
// via WebCrypto / pure-JS AES-128-CTR, and feeds clean fMP4 segments into MediaSource.
// Zero server video bandwidth, zero server ffmpeg load, instant native seeking.

import type { StreamOption } from '@/api/client'
import { createCencDecryptor, type CencDecryptor } from './aesCtr'
import { buildInitSegment, buildMediaSegment, locateMoovBox, parseMoov, type ParsedMp4 } from './cencMp4'

export class DirectPlaybackUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DirectPlaybackUnsupportedError'
  }
}

export class DirectCencSession {
  private video: HTMLVideoElement
  private stream: StreamOption
  private mediaSource: MediaSource | null = null
  private objectUrl = ''
  private parsed: ParsedMp4 | null = null
  private decryptor: CencDecryptor | null = null
  private activeUrl = ''

  private videoSb: SourceBuffer | null = null
  private audioSb: SourceBuffer | null = null
  private abortCtrl = new AbortController()
  private destroyed = false

  private loadedSegments = new Set<number>()
  private nextSegIndex = 0
  private seqNum = 1
  private pumping = false
  private pumpQueued = false
  private seekToken = 0

  private onTimeUpdateBound: () => void
  private onSeekingBound: () => void

  constructor(video: HTMLVideoElement, stream: StreamOption) {
    this.video = video
    this.stream = stream
    this.onTimeUpdateBound = () => this.schedulePump()
    this.onSeekingBound = () => this.handleSeeking()
  }

  static canAttempt(stream: StreamOption): boolean {
    if (typeof MediaSource === 'undefined') return false
    if (!stream.direct_url) return false
    // Separate-audio DASH titles still fall back to server remuxing
    if (stream.has_separate_audio) return false
    return true
  }

  async start(startSeconds = 0): Promise<void> {
    if (!DirectCencSession.canAttempt(this.stream)) {
      throw new DirectPlaybackUnsupportedError('Browser or stream ineligible for direct MSE')
    }

    const candidates = [this.stream.direct_url!]
    if (this.stream.backup_url && this.stream.backup_url !== this.stream.direct_url) {
      candidates.push(this.stream.backup_url)
    }

    // 1. Fetch leading bytes and parse complete moov atom directly from CDN
    let moovBytes: Uint8Array | null = null
    let moovOffsetInBuf = 0
    let moovSize = 0
    let lastErr: unknown = null

    for (const url of candidates) {
      try {
        const prefix = await this.fetchRange(url, 0, 524287)
        const loc = locateMoovBox(prefix)
        if (!loc) {
          throw new DirectPlaybackUnsupportedError('moov atom not at file start')
        }
        if (loc.start + loc.size <= prefix.byteLength) {
          moovBytes = prefix
          moovOffsetInBuf = loc.start
          moovSize = loc.size
        } else {
          const rest = await this.fetchRange(url, prefix.byteLength, loc.start + loc.size - 1)
          const combined = new Uint8Array(prefix.byteLength + rest.byteLength)
          combined.set(prefix, 0)
          combined.set(rest, prefix.byteLength)
          moovBytes = combined
          moovOffsetInBuf = loc.start
          moovSize = loc.size
        }
        this.activeUrl = url
        break
      } catch (e) {
        if (this.destroyed) return
        lastErr = e
      }
    }

    if (this.destroyed) return
    if (!moovBytes || !this.activeUrl) {
      throw lastErr instanceof Error ? lastErr : new DirectPlaybackUnsupportedError('Failed to fetch moov from CDN')
    }

    const parsed = parseMoov(moovBytes, moovOffsetInBuf, moovSize)
    if (!parsed.videoTrack || parsed.segments.length === 0) {
      throw new DirectPlaybackUnsupportedError('No playable video track parsed')
    }

    // Verify browser MSE support for the exact video & audio codecs
    const videoMime = this.pickSupportedVideoMime(parsed.videoTrack.mimeCodec)
    if (!videoMime) {
      throw new DirectPlaybackUnsupportedError(`MSE does not support video codec: ${parsed.videoTrack.mimeCodec}`)
    }
    let audioMime = ''
    if (parsed.audioTrack) {
      const cand = `audio/mp4; codecs="${parsed.audioTrack.mimeCodec}"`
      if (MediaSource.isTypeSupported(cand)) {
        audioMime = cand
      } else if (MediaSource.isTypeSupported('audio/mp4; codecs="mp4a.40.2"')) {
        audioMime = 'audio/mp4; codecs="mp4a.40.2"'
      }
    }

    if ((parsed.videoTrack.encrypted || parsed.audioTrack?.encrypted) && !this.stream.key_hex) {
      throw new DirectPlaybackUnsupportedError('Missing CENC key for encrypted stream')
    }
    if (this.stream.key_hex) {
      this.decryptor = await createCencDecryptor(this.stream.key_hex)
    }
    if (this.destroyed) return

    this.parsed = parsed

    // 2. Attach MediaSource to <video> and append clean Init Segments
    const ms = new MediaSource()
    this.mediaSource = ms
    this.objectUrl = URL.createObjectURL(ms)

    const sourceOpened = new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        ms.removeEventListener('sourceopen', onOpen)
        resolve()
      }
      ms.addEventListener('sourceopen', onOpen)
      setTimeout(() => reject(new Error('MediaSource open timeout')), 5000)
    })

    this.video.src = this.objectUrl
    this.video.load()
    await sourceOpened
    if (this.destroyed || ms.readyState !== 'open') return

    if (parsed.durationSec > 0) {
      try {
        ms.duration = parsed.durationSec
      } catch {
        // ignore if browser defers duration
      }
    }

    this.videoSb = ms.addSourceBuffer(videoMime)
    if (audioMime && parsed.audioTrack) {
      this.audioSb = ms.addSourceBuffer(audioMime)
    }

    await this.appendToBuffer(this.videoSb, buildInitSegment(parsed.videoTrack))
    if (this.audioSb && parsed.audioTrack) {
      await this.appendToBuffer(this.audioSb, buildInitSegment(parsed.audioTrack))
    }
    if (this.destroyed) return

    // Position at initial resume point if requested
    const startAt = startSeconds > 1 && startSeconds < parsed.durationSec - 2 ? startSeconds : 0
    this.nextSegIndex = this.findSegmentForTime(startAt)
    if (startAt > 0) {
      this.video.currentTime = startAt
    }

    this.video.addEventListener('timeupdate', this.onTimeUpdateBound)
    this.video.addEventListener('seeking', this.onSeekingBound)

    // Kick off first GOP immediately
    this.schedulePump()
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.seekToken++
    this.abortCtrl.abort()
    this.video.removeEventListener('timeupdate', this.onTimeUpdateBound)
    this.video.removeEventListener('seeking', this.onSeekingBound)
    if (this.mediaSource && this.mediaSource.readyState === 'open') {
      try {
        this.mediaSource.endOfStream()
      } catch {
        // ignore
      }
    }
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl)
      this.objectUrl = ''
    }
    this.mediaSource = null
    this.videoSb = null
    this.audioSb = null
  }

  private pickSupportedVideoMime(codec: string): string {
    const candidates = [`video/mp4; codecs="${codec}"`]
    if (codec.startsWith('hvc1.')) {
      candidates.push(`video/mp4; codecs="${codec.replace('hvc1.', 'hev1.')}"`)
      candidates.push('video/mp4; codecs="hvc1.1.6.L120.90"')
      candidates.push('video/mp4; codecs="hev1.1.6.L120.90"')
    }
    for (const mime of candidates) {
      if (MediaSource.isTypeSupported(mime)) return mime
    }
    return ''
  }

  private findSegmentForTime(sec: number): number {
    if (!this.parsed || this.parsed.segments.length === 0) return 0
    const segs = this.parsed.segments
    for (let i = 0; i < segs.length; i++) {
      if (sec < segs[i].endSec) return i
    }
    return segs.length - 1
  }

  private isTimeBuffered(sec: number): boolean {
    const b = this.video.buffered
    for (let i = 0; i < b.length; i++) {
      if (sec >= b.start(i) - 0.25 && sec <= b.end(i) - 0.1) return true
    }
    return false
  }

  private handleSeeking() {
    if (this.destroyed || !this.parsed) return
    const target = this.video.currentTime
    const targetSeg = this.findSegmentForTime(target)
    if (this.isTimeBuffered(target) && this.loadedSegments.has(targetSeg)) {
      this.schedulePump()
      return
    }
    // Cancel in-flight segment fetch and jump immediately to target GOP!
    this.seekToken++
    this.abortCtrl.abort()
    this.abortCtrl = new AbortController()
    this.nextSegIndex = targetSeg
    this.schedulePump()
  }

  private schedulePump() {
    if (this.destroyed) return
    if (this.pumping) {
      this.pumpQueued = true
      return
    }
    void this.pumpLoop()
  }

  private async pumpLoop() {
    if (this.pumping || this.destroyed || !this.parsed) return
    this.pumping = true
    try {
      while (!this.destroyed) {
        this.pumpQueued = false
        const token = this.seekToken
        const segs = this.parsed.segments
        const curTime = this.video.currentTime

        // Find next unloaded segment within 22s lookahead window
        let segIdx = this.nextSegIndex
        while (segIdx < segs.length && this.loadedSegments.has(segIdx)) {
          segIdx++
        }
        this.nextSegIndex = segIdx

        if (segIdx >= segs.length) {
          // If the final segment is loaded and no gaps remain ahead, signal endOfStream
          if (this.mediaSource && this.mediaSource.readyState === 'open' && !this.videoSb?.updating && !this.audioSb?.updating) {
            try {
              this.mediaSource.endOfStream()
            } catch {
              // ignore
            }
          }
          break
        }

        const seg = segs[segIdx]
        // Stop prefetching if we already have >= 22s buffered ahead of playhead
        if (seg.startSec > curTime + 22 && this.isTimeBuffered(curTime)) {
          break
        }

        await this.evictOldBuffers(curTime)
        if (this.destroyed || token !== this.seekToken) continue

        try {
          await this.fetchDecryptAndAppend(segIdx, token)
        } catch (e: any) {
          if (this.destroyed || token !== this.seekToken || e?.name === 'AbortError') {
            continue
          }
          // Try backup URL once on transient CDN error
          if (this.stream.backup_url && this.activeUrl !== this.stream.backup_url) {
            this.activeUrl = this.stream.backup_url
            continue
          }
          break
        }

        if (!this.pumpQueued && seg.endSec > this.video.currentTime + 22) {
          break
        }
      }
    } finally {
      this.pumping = false
      if (this.pumpQueued && !this.destroyed) {
        this.schedulePump()
      }
    }
  }

  private async fetchDecryptAndAppend(segIdx: number, token: number) {
    if (!this.parsed || !this.videoSb) return
    const seg = this.parsed.segments[segIdx]
    if (seg.maxByte < seg.minByte) {
      this.loadedSegments.add(segIdx)
      return
    }

    const rawRange = await this.fetchRange(this.activeUrl, seg.minByte, seg.maxByte)
    if (this.destroyed || token !== this.seekToken) return

    const vTrack = this.parsed.videoTrack!
    const vSamples = vTrack.samples.slice(seg.videoStart, seg.videoEnd)
    const vPayloads: Uint8Array[] = new Array(vSamples.length)
    for (let i = 0; i < vSamples.length; i++) {
      const s = vSamples[i]
      const slice = rawRange.subarray(s.offset - seg.minByte, s.offset - seg.minByte + s.size)
      vPayloads[i] =
        vTrack.encrypted && this.decryptor && s.iv
          ? await this.decryptor.decrypt(slice, s.iv, s.subsamples)
          : slice
    }
    if (this.destroyed || token !== this.seekToken) return

    const vSegBytes = buildMediaSegment(vTrack.id, this.seqNum++, vSamples, vPayloads)
    await this.appendToBuffer(this.videoSb, vSegBytes)

    if (this.audioSb && this.parsed.audioTrack && seg.audioEnd > seg.audioStart) {
      const aTrack = this.parsed.audioTrack
      const aSamples = aTrack.samples.slice(seg.audioStart, seg.audioEnd)
      const aPayloads: Uint8Array[] = new Array(aSamples.length)
      for (let i = 0; i < aSamples.length; i++) {
        const s = aSamples[i]
        const slice = rawRange.subarray(s.offset - seg.minByte, s.offset - seg.minByte + s.size)
        aPayloads[i] =
          aTrack.encrypted && this.decryptor && s.iv
            ? await this.decryptor.decrypt(slice, s.iv, s.subsamples)
            : slice
      }
      if (this.destroyed || token !== this.seekToken) return
      const aSegBytes = buildMediaSegment(aTrack.id, this.seqNum++, aSamples, aPayloads)
      await this.appendToBuffer(this.audioSb, aSegBytes)
    }

    this.loadedSegments.add(segIdx)
    this.nextSegIndex = segIdx + 1
  }

  private async fetchRange(url: string, start: number, end: number): Promise<Uint8Array> {
    const resp = await fetch(url, {
      headers: { Range: `bytes=${start}-${end}` },
      signal: this.abortCtrl.signal,
    })
    if (!resp.ok) {
      throw new Error(`CDN Range HTTP ${resp.status}`)
    }
    return new Uint8Array(await resp.arrayBuffer())
  }

  private async appendToBuffer(sb: SourceBuffer, data: Uint8Array): Promise<void> {
    if (this.destroyed || !this.mediaSource || this.mediaSource.readyState !== 'open') return
    if (sb.updating) {
      await waitUpdateEnd(sb)
    }
    if (this.destroyed || !this.mediaSource || this.mediaSource.readyState !== 'open') return
    const copy = new Uint8Array(new ArrayBuffer(data.byteLength))
    copy.set(data)
    sb.appendBuffer(copy)
    await waitUpdateEnd(sb)
  }

  private async evictOldBuffers(curTime: number) {
    const cutoff = curTime - 35
    if (cutoff <= 2) return
    for (const sb of [this.videoSb, this.audioSb]) {
      if (!sb || this.destroyed || !this.mediaSource || this.mediaSource.readyState !== 'open') continue
      if (sb.buffered.length > 0 && sb.buffered.start(0) < cutoff - 5) {
        if (sb.updating) await waitUpdateEnd(sb)
        if (this.destroyed) return
        try {
          sb.remove(0, cutoff)
          await waitUpdateEnd(sb)
        } catch {
          // ignore
        }
      }
    }
    if (this.parsed) {
      for (const idx of this.loadedSegments) {
        if (this.parsed.segments[idx].endSec < cutoff) {
          this.loadedSegments.delete(idx)
        }
      }
    }
  }
}

function waitUpdateEnd(sb: SourceBuffer): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      sb.removeEventListener('updateend', done)
      sb.removeEventListener('error', done)
      resolve()
    }
    sb.addEventListener('updateend', done)
    sb.addEventListener('error', done)
  })
}
