import { createHash } from 'node:crypto'

function digest({ anchor, label, clip, duplicateOf, omission }) {
  const hash = createHash('sha256').update(JSON.stringify([anchor, label, duplicateOf, omission, clip.start, clip.end,
    clip.audio?.length, clip.frames.map(f => [f.time, f.bytes.length])]))
  for (const frame of clip.frames) hash.update(frame.bytes)
  if (clip.audio) hash.update(clip.audio)
  return hash.digest('hex')
}

// Payloads are private to one agent + route. Only the byte accounting is global.
const MiB = 1024 ** 2
const pool = new Set()
let resident = 0
export const limits = Object.freeze({ bytes: 8 * MiB, frames: 32, groups: 32, global: 64 * MiB, idle: 900000 })

// Never pin the full backing store of a JPEG slice, a request or a session.
function snapshot(clip) {
  return { start: clip.start, end: clip.end, size: clip.size,
    audio: clip.audio && Buffer.from(clip.audio),
    frames: clip.frames.map(({ time, bytes }) => ({ time, bytes: Buffer.from(bytes) })) }
}

export class ReplayLedger {
  records = new Map()
  bytes = 0
  generation = 0
  timer = null
  expires = 0

  touch() {
    if (!this.records.size) return
    clearTimeout(this.timer)
    this.expires = Date.now() + limits.idle
    this.timer = setTimeout(() => this.clear(), limits.idle)
    this.timer.unref?.()
    pool.delete(this)
    pool.add(this)
  }

  clear() {
    this.generation++
    clearTimeout(this.timer)
    this.timer = null
    pool.delete(this)
    resident -= this.bytes
    this.bytes = 0
    this.records.clear()
  }

  begin(visible) {
    if (Date.now() >= this.expires) this.clear()
    for (const [key, record] of this.records) {
      if (visible.has(key)) continue
      this.records.delete(key)
      this.bytes -= record.clip.size
      resident -= record.clip.size
    }
    if (!this.records.size) this.clear()
    else this.touch()
    return ++this.generation
  }

  // Commit only the blocks actually present in the last confirmed request. A
  // missing historical entry is never reconstructed from a receipt alone.
  commit(generation, sent) {
    if (generation !== this.generation) return
    let bytes = 0, frames = 0
    const next = new Map()
    // Existing snapshots first, then new candidates. No capacity churn on append.
    const keys = new Set()
    for (const key of [...this.records.keys(), ...sent.keys()]) {
      const record = sent.get(key)
      if (record?.parent) keys.add(record.parent)
      if (record?.duplicateOf) keys.add(record.duplicateOf)
      keys.add(key)
    }
    for (const key of keys) {
      const record = sent.get(key)
      if (!record || next.size >= limits.groups || (record.parent && !next.has(record.parent)) ||
          (record.duplicateOf && !next.has(record.duplicateOf))) continue
      const { clip } = record
      if (bytes + clip.size > limits.bytes || frames + clip.frames.length > limits.frames) continue
      const previous = this.records.get(key)
      const fingerprint = record === previous ? previous.fingerprint : digest(record)
      next.set(key, previous?.fingerprint === fingerprint ? previous : { ...record, fingerprint, clip: snapshot(clip) })
      bytes += clip.size
      frames += clip.frames.length
    }
    this.clear()
    if (!next.size) return
    while (resident + bytes > limits.global) pool.values().next().value.clear()
    this.records = next
    resident += bytes
    this.bytes = bytes
    this.touch()
  }
}
