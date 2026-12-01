export interface ScrollFrameMeta {
  timeMs: number
  scrollBp: number // 0..10000 basis points (0.00%..100.00%)
  mimeType: "image/webp" | "image/jpeg"
  bytes: Uint8Array
}

export interface EncodedScrollRecording {
  fps: number
  durationMs: number
  width: number
  height: number
  frames: ScrollFrameMeta[]
}

const MAGIC = [0x50, 0x4c, 0x46, 0x52] as const // "PLFR"
const PACK_VERSION = 1
const HEADER_BYTES = 20
const FRAME_HEADER_BYTES = 12

export function encodeScrollRecordingPack(
  rec: EncodedScrollRecording
): Uint8Array {
  let payloadSize = 0
  for (const frame of rec.frames) {
    payloadSize += FRAME_HEADER_BYTES + frame.bytes.byteLength
  }

  const out = new Uint8Array(HEADER_BYTES + payloadSize)
  const view = new DataView(out.buffer)

  out[0] = MAGIC[0]
  out[1] = MAGIC[1]
  out[2] = MAGIC[2]
  out[3] = MAGIC[3]
  view.setUint16(4, PACK_VERSION, true)
  view.setUint16(6, Math.max(1, Math.min(120, Math.round(rec.fps))), true)
  view.setUint32(8, Math.max(0, Math.round(rec.durationMs)), true)
  view.setUint16(12, Math.max(1, Math.min(65535, Math.round(rec.width))), true)
  view.setUint16(14, Math.max(1, Math.min(65535, Math.round(rec.height))), true)
  view.setUint32(16, rec.frames.length, true)

  let offset = HEADER_BYTES
  for (const frame of rec.frames) {
    view.setUint32(offset, Math.max(0, Math.round(frame.timeMs)), true)
    view.setUint16(
      offset + 4,
      Math.max(0, Math.min(10000, Math.round(frame.scrollBp))),
      true
    )
    view.setUint16(offset + 6, frame.mimeType === "image/jpeg" ? 2 : 1, true)
    view.setUint32(offset + 8, frame.bytes.byteLength, true)
    out.set(frame.bytes, offset + FRAME_HEADER_BYTES)
    offset += FRAME_HEADER_BYTES + frame.bytes.byteLength
  }

  return out
}

export function decodeScrollRecordingPack(
  buffer: ArrayBuffer | Uint8Array
): EncodedScrollRecording {
  const bytes =
    buffer instanceof Uint8Array
      ? buffer
      : new Uint8Array(buffer)
  if (bytes.byteLength < HEADER_BYTES) {
    throw new Error("Invalid scroll frame pack: truncated header.")
  }

  if (
    bytes[0] !== MAGIC[0] ||
    bytes[1] !== MAGIC[1] ||
    bytes[2] !== MAGIC[2] ||
    bytes[3] !== MAGIC[3]
  ) {
    throw new Error("Invalid scroll frame pack: bad magic header.")
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const version = view.getUint16(4, true)
  if (version !== PACK_VERSION) {
    throw new Error(`Unsupported scroll frame pack version: ${version}.`)
  }

  const fps = view.getUint16(6, true)
  const durationMs = view.getUint32(8, true)
  const width = view.getUint16(12, true)
  const height = view.getUint16(14, true)
  const frameCount = view.getUint32(16, true)

  const frames: ScrollFrameMeta[] = []
  let offset = HEADER_BYTES

  for (let i = 0; i < frameCount; i++) {
    if (offset + FRAME_HEADER_BYTES > bytes.byteLength) {
      throw new Error("Invalid scroll frame pack: truncated frame header.")
    }
    const timeMs = view.getUint32(offset, true)
    const scrollBp = view.getUint16(offset + 4, true)
    const mimeCode = view.getUint16(offset + 6, true)
    const byteLen = view.getUint32(offset + 8, true)
    const dataStart = offset + FRAME_HEADER_BYTES
    const dataEnd = dataStart + byteLen
    if (dataEnd > bytes.byteLength) {
      throw new Error("Invalid scroll frame pack: truncated frame payload.")
    }

    frames.push({
      timeMs,
      scrollBp,
      mimeType: mimeCode === 2 ? "image/jpeg" : "image/webp",
      bytes: bytes.subarray(dataStart, dataEnd),
    })
    offset = dataEnd
  }

  return {
    fps,
    durationMs,
    width,
    height,
    frames,
  }
}
