const PNG_SIGNATURE = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32Bytes(parts: Uint8Array[]): number {
  let c = 0xffffffff
  for (const bytes of parts) {
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8)
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  let total = 0
  for (const c of chunks) total += c.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!
  )
}

function writeFourCC(target: Uint8Array, offset: number, code: string) {
  for (let i = 0; i < 4; i++) {
    target[offset + i] = code.charCodeAt(i)
  }
}

function writeUint24LE(target: Uint8Array, offset: number, value: number) {
  const v = Math.max(0, Math.min(0xffffff, Math.round(value)))
  target[offset] = v & 0xff
  target[offset + 1] = (v >>> 8) & 0xff
  target[offset + 2] = (v >>> 16) & 0xff
}

function extractWebPFrameBitstream(bytes: Uint8Array): {
  bitstream: Uint8Array
  hasAlpha: boolean
} {
  if (
    bytes.length < 16 ||
    readFourCC(bytes, 0) !== "RIFF" ||
    readFourCC(bytes, 8) !== "WEBP"
  ) {
    throw new Error(
      "This browser does not support native WebP frame encoding. Choose GIF, APNG, or WebM instead."
    )
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const subChunks: Uint8Array[] = []
  let hasAlpha = false
  let offset = 12

  while (offset + 8 <= bytes.length) {
    const fourCC = readFourCC(bytes, offset)
    const size = view.getUint32(offset + 4, true)
    const payloadStart = offset + 8
    const payloadEnd = payloadStart + size
    if (payloadEnd > bytes.length) break

    const paddedEnd = payloadEnd + (size & 1)
    if (fourCC === "ALPH" || fourCC === "VP8 " || fourCC === "VP8L") {
      if (fourCC === "ALPH") {
        hasAlpha = true
      } else if (fourCC === "VP8L" && size >= 5) {
        // VP8L signature byte 0x2f, then 4 bytes header; bit 28 (byte +4 bit 4) indicates alpha
        if ((bytes[payloadStart + 4]! & 0x10) !== 0) {
          hasAlpha = true
        }
      }

      const chunkTotalLen = 8 + size + (size & 1)
      const chunkBuf = new Uint8Array(chunkTotalLen)
      chunkBuf.set(bytes.subarray(offset, Math.min(paddedEnd, bytes.length)), 0)
      subChunks.push(chunkBuf)
    }

    offset = Math.max(offset + 8, paddedEnd)
  }

  if (subChunks.length === 0) {
    throw new Error("Could not extract WebP frame bitstream chunks.")
  }

  return {
    bitstream: concatChunks(subChunks),
    hasAlpha,
  }
}

export function muxAnimatedWebPFrames(
  frames: Array<{ bytes: Uint8Array; delayMs: number }>,
  width: number,
  height: number,
  loop = true
): Uint8Array {
  if (frames.length === 0) {
    throw new Error("No frames provided for Animated WebP export.")
  }
  const extracted = frames.map((frame) => ({
    ...extractWebPFrameBitstream(frame.bytes),
    delayMs: Math.max(10, Math.round(frame.delayMs)),
  }))

  const anyAlpha = extracted.some((f) => f.hasAlpha)

  // VP8X chunk (8 + 10 = 18 bytes)
  const vp8x = new Uint8Array(18)
  const vp8xView = new DataView(vp8x.buffer)
  writeFourCC(vp8x, 0, "VP8X")
  vp8xView.setUint32(4, 10, true)
  vp8x[8] = 0x02 | (anyAlpha ? 0x10 : 0) // Animation + optional Alpha
  writeUint24LE(vp8x, 12, width - 1)
  writeUint24LE(vp8x, 15, height - 1)

  // ANIM chunk (8 + 6 = 14 bytes)
  const anim = new Uint8Array(14)
  const animView = new DataView(anim.buffer)
  writeFourCC(anim, 0, "ANIM")
  animView.setUint32(4, 6, true)
  animView.setUint32(8, 0, true) // transparent background BGRA
  animView.setUint16(12, loop ? 0 : 1, true) // 0 = infinite loop, 1 = play once

  const anmfChunks = extracted.map((frame) => {
    const payloadSize = 16 + frame.bitstream.length
    const paddedPayloadSize = payloadSize + (payloadSize & 1)
    const chunk = new Uint8Array(8 + paddedPayloadSize)
    const view = new DataView(chunk.buffer)
    writeFourCC(chunk, 0, "ANMF")
    view.setUint32(4, payloadSize, true)
    // Frame X = 0, Y = 0
    writeUint24LE(chunk, 8, 0)
    writeUint24LE(chunk, 11, 0)
    writeUint24LE(chunk, 14, width - 1)
    writeUint24LE(chunk, 17, height - 1)
    writeUint24LE(chunk, 20, frame.delayMs)
    chunk[23] = 0x02 // Do not blend (replace entire frame), no disposal
    chunk.set(frame.bitstream, 24)
    return chunk
  })

  const body = concatChunks([vp8x, anim, ...anmfChunks])
  const riffHeader = new Uint8Array(12)
  const riffView = new DataView(riffHeader.buffer)
  writeFourCC(riffHeader, 0, "RIFF")
  riffView.setUint32(4, 4 + body.length, true)
  writeFourCC(riffHeader, 8, "WEBP")

  return concatChunks([riffHeader, body])
}

export async function encodeAnimatedWebP(
  frames: Array<{ blob: Blob; delayMs: number }>,
  width: number,
  height: number,
  loop = true
): Promise<Blob> {
  const buffers = await Promise.all(
    frames.map(async (f) => ({
      bytes: new Uint8Array(await f.blob.arrayBuffer()),
      delayMs: f.delayMs,
    }))
  )
  const webpBytes = muxAnimatedWebPFrames(buffers, width, height, loop)
  return new Blob([webpBytes.buffer as ArrayBuffer], { type: "image/webp" })
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type)
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length, false)
  out.set(typeBytes, 4)
  out.set(data, 8)
  const crc = crc32Bytes([typeBytes, data])
  view.setUint32(8 + data.length, crc, false)
  return out
}

function parsePngChunks(bytes: Uint8Array): {
  ihdr: Uint8Array
  plte: Uint8Array | null
  trns: Uint8Array | null
  idatData: Uint8Array
} {
  if (bytes.length < 33) {
    throw new Error("Invalid PNG frame buffer.")
  }
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      throw new Error("Expected PNG-encoded frame for APNG export.")
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let ihdr: Uint8Array | null = null
  let plte: Uint8Array | null = null
  let trns: Uint8Array | null = null
  const idatParts: Uint8Array[] = []
  let offset = 8

  while (offset + 12 <= bytes.length) {
    const len = view.getUint32(offset, false)
    const type = readFourCC(bytes, offset + 4)
    const dataStart = offset + 8
    const dataEnd = dataStart + len
    if (dataEnd + 4 > bytes.length) break
    const payload = bytes.subarray(dataStart, dataEnd)
    if (type === "IHDR" && !ihdr) {
      ihdr = payload.slice()
    } else if (type === "PLTE" && !plte) {
      plte = payload.slice()
    } else if (type === "tRNS" && !trns) {
      trns = payload.slice()
    } else if (type === "IDAT") {
      idatParts.push(payload.slice())
    } else if (type === "IEND") {
      break
    }
    offset = dataEnd + 4
  }

  if (!ihdr || idatParts.length === 0) {
    throw new Error("Missing IHDR or IDAT data in PNG frame.")
  }

  return {
    ihdr,
    plte,
    trns,
    idatData: concatChunks(idatParts),
  }
}

function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function muxApngFrames(
  frames: Array<{ bytes: Uint8Array; delayMs: number }>,
  width: number,
  height: number,
  loop = true
): Uint8Array {
  if (frames.length === 0) {
    throw new Error("No frames provided for APNG export.")
  }
  const parsed = frames.map((f) => ({
    ...parsePngChunks(f.bytes),
    delayMs: Math.max(10, Math.min(65535, Math.round(f.delayMs))),
  }))

  const baseIhdr = parsed[0]!.ihdr
  const basePlte = parsed[0]!.plte
  const baseTrns = parsed[0]!.trns
  for (let i = 1; i < parsed.length; i++) {
    const frameIhdr = parsed[i]!.ihdr
    if (!bytesEqual(baseIhdr, frameIhdr)) {
      throw new Error(
        "Incompatible PNG frame header encountered during APNG muxing."
      )
    }
    if (baseIhdr[9] === 3 && !bytesEqual(basePlte, parsed[i]!.plte)) {
      throw new Error(
        "Indexed PNG frames with differing palettes cannot be muxed into APNG."
      )
    }
    if (!bytesEqual(baseTrns, parsed[i]!.trns)) {
      throw new Error(
        "PNG frames with differing transparency (tRNS) chunks cannot be muxed into APNG."
      )
    }
  }

  const parts: Uint8Array[] = [PNG_SIGNATURE]
  parts.push(makePngChunk("IHDR", baseIhdr))

  // acTL chunk
  const actl = new Uint8Array(8)
  const actlView = new DataView(actl.buffer)
  actlView.setUint32(0, parsed.length, false)
  actlView.setUint32(4, loop ? 0 : 1, false) // 0 = infinite loop, 1 = play once
  parts.push(makePngChunk("acTL", actl))

  if (basePlte) {
    parts.push(makePngChunk("PLTE", basePlte))
  }
  if (baseTrns) {
    parts.push(makePngChunk("tRNS", baseTrns))
  }

  let seq = 0
  const buildFcTL = (delayMs: number) => {
    const fctl = new Uint8Array(26)
    const view = new DataView(fctl.buffer)
    view.setUint32(0, seq++, false)
    view.setUint32(4, width, false)
    view.setUint32(8, height, false)
    view.setUint32(12, 0, false)
    view.setUint32(16, 0, false)
    view.setUint16(20, delayMs, false)
    view.setUint16(22, 1000, false)
    fctl[24] = 0 // dispose_op: none
    fctl[25] = 0 // blend_op: source
    return makePngChunk("fcTL", fctl)
  }

  // Frame 0 uses IDAT
  parts.push(buildFcTL(parsed[0]!.delayMs))
  parts.push(makePngChunk("IDAT", parsed[0]!.idatData))

  // Subsequent frames use fdAT
  for (let i = 1; i < parsed.length; i++) {
    parts.push(buildFcTL(parsed[i]!.delayMs))
    const frameIdat = parsed[i]!.idatData
    const fdat = new Uint8Array(4 + frameIdat.length)
    new DataView(fdat.buffer).setUint32(0, seq++, false)
    fdat.set(frameIdat, 4)
    parts.push(makePngChunk("fdAT", fdat))
  }

  parts.push(makePngChunk("IEND", new Uint8Array(0)))
  return concatChunks(parts)
}

export async function encodeApng(
  frames: Array<{ blob: Blob; delayMs: number }>,
  width: number,
  height: number,
  loop = true
): Promise<Blob> {
  const buffers = await Promise.all(
    frames.map(async (f) => ({
      bytes: new Uint8Array(await f.blob.arrayBuffer()),
      delayMs: f.delayMs,
    }))
  )
  const apngBytes = muxApngFrames(buffers, width, height, loop)
  return new Blob([apngBytes.buffer as ArrayBuffer], { type: "image/png" })
}

const BAYER_4X4 = [
  -7, 1, -5, 3,
  5, -3, 7, -1,
  -4, 4, -6, 2,
  8, 0, 6, -2,
]

interface ColorBox {
  indices: number[]
  rMin: number
  rMax: number
  gMin: number
  gMax: number
  bMin: number
  bMax: number
  population: number
}

function buildMedianCutPalette(rgba: Uint8ClampedArray): {
  palette: Uint8Array
  hasTransparency: boolean
} {
  const counts = new Uint32Array(32768)
  const sumR = new Uint32Array(32768)
  const sumG = new Uint32Array(32768)
  const sumB = new Uint32Array(32768)

  const totalPixels = rgba.length >>> 2
  const stride = totalPixels > 320_000 ? 2 : 1
  let hasTransparency = false
  let opaqueCount = 0

  for (let p = 0; p < totalPixels; p++) {
    const idx = p << 2
    if (rgba[idx + 3]! < 128) {
      hasTransparency = true
      continue
    }
    const sampleThis = stride === 1 || (opaqueCount & 1) === 0
    opaqueCount++
    if (!sampleThis) continue
    const r = rgba[idx]!
    const g = rgba[idx + 1]!
    const b = rgba[idx + 2]!
    const key = ((r >>> 3) << 10) | ((g >>> 3) << 5) | (b >>> 3)
    counts[key] = counts[key]! + 1
    sumR[key] = sumR[key]! + r
    sumG[key] = sumG[key]! + g
    sumB[key] = sumB[key]! + b
  }

  const maxColors = hasTransparency ? 255 : 256
  const activeKeys: number[] = []
  for (let k = 0; k < 32768; k++) {
    if (counts[k]! > 0) activeKeys.push(k)
  }

  const makeBox = (indices: number[]): ColorBox => {
    let rMin = 31
    let rMax = 0
    let gMin = 31
    let gMax = 0
    let bMin = 31
    let bMax = 0
    let population = 0
    for (const k of indices) {
      const r5 = (k >>> 10) & 31
      const g5 = (k >>> 5) & 31
      const b5 = k & 31
      if (r5 < rMin) rMin = r5
      if (r5 > rMax) rMax = r5
      if (g5 < gMin) gMin = g5
      if (g5 > gMax) gMax = g5
      if (b5 < bMin) bMin = b5
      if (b5 > bMax) bMax = b5
      population += counts[k]!
    }
    return { indices, rMin, rMax, gMin, gMax, bMin, bMax, population }
  }

  const boxes: ColorBox[] = activeKeys.length > 0 ? [makeBox(activeKeys)] : []

  while (boxes.length > 0 && boxes.length < maxColors) {
    let bestIdx = -1
    let bestScore = -1
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i]!
      if (box.indices.length < 2) continue
      const span = Math.max(
        box.rMax - box.rMin,
        box.gMax - box.gMin,
        box.bMax - box.bMin
      )
      const score = span * Math.sqrt(box.population)
      if (score > bestScore) {
        bestScore = score
        bestIdx = i
      }
    }
    if (bestIdx === -1) break

    const target = boxes[bestIdx]!
    const rSpan = target.rMax - target.rMin
    const gSpan = target.gMax - target.gMin
    const bSpan = target.bMax - target.bMin
    const channel =
      rSpan >= gSpan && rSpan >= bSpan ? 0 : gSpan >= bSpan ? 1 : 2

    target.indices.sort((a, b) => {
      const va = channel === 0 ? (a >>> 10) & 31 : channel === 1 ? (a >>> 5) & 31 : a & 31
      const vb = channel === 0 ? (b >>> 10) & 31 : channel === 1 ? (b >>> 5) & 31 : b & 31
      return va - vb
    })

    let splitAt = 1
    let accPop = 0
    const halfPop = target.population / 2
    for (let i = 0; i < target.indices.length - 1; i++) {
      accPop += counts[target.indices[i]!]!
      if (accPop >= halfPop) {
        splitAt = Math.max(1, i + 1)
        break
      }
    }

    const left = target.indices.slice(0, splitAt)
    const right = target.indices.slice(splitAt)
    boxes.splice(bestIdx, 1, makeBox(left), makeBox(right))
  }

  const palette = new Uint8Array(256 * 3)
  for (let i = 0; i < boxes.length && i < maxColors; i++) {
    const box = boxes[i]!
    let totalW = 0
    let tr = 0
    let tg = 0
    let tb = 0
    for (const k of box.indices) {
      totalW += counts[k]!
      tr += sumR[k]!
      tg += sumG[k]!
      tb += sumB[k]!
    }
    if (totalW > 0) {
      palette[i * 3] = Math.round(tr / totalW)
      palette[i * 3 + 1] = Math.round(tg / totalW)
      palette[i * 3 + 2] = Math.round(tb / totalW)
    }
  }
  return { palette, hasTransparency }
}

function quantizeAndDitherFrame(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  palette: Uint8Array,
  hasTransparency: boolean
): Uint8Array {
  const totalPixels = width * height
  const indexed = new Uint8Array(totalPixels)
  const lut = new Int16Array(32768)
  lut.fill(-1)
  const opaqueLimit = hasTransparency ? 255 : 256

  const nearestPaletteIndex = (r5: number, g5: number, b5: number): number => {
    const key = (r5 << 10) | (g5 << 5) | b5
    const cached = lut[key]!
    if (cached >= 0) return cached

    const r = (r5 << 3) | (r5 >>> 2)
    const g = (g5 << 3) | (g5 >>> 2)
    const b = (b5 << 3) | (b5 >>> 2)

    let bestIdx = 0
    let bestDist = Infinity
    for (let i = 0; i < opaqueLimit; i++) {
      const pi = i * 3
      const dr = r - palette[pi]!
      const dg = g - palette[pi + 1]!
      const db = b - palette[pi + 2]!
      const dist = dr * dr * 2 + dg * dg * 4 + db * db
      if (dist < bestDist) {
        bestDist = dist
        bestIdx = i
        if (dist === 0) break
      }
    }
    lut[key] = bestIdx
    return bestIdx
  }

  for (let y = 0; y < height; y++) {
    const rowOff = (y & 3) << 2
    const rowPixelStart = y * width
    for (let x = 0; x < width; x++) {
      const p = rowPixelStart + x
      const idx = p << 2
      if (hasTransparency && rgba[idx + 3]! < 128) {
        indexed[p] = 255
        continue
      }
      const d = BAYER_4X4[rowOff | (x & 3)]!
      const r = Math.max(0, Math.min(255, rgba[idx]! + d))
      const g = Math.max(0, Math.min(255, rgba[idx + 1]! + d))
      const b = Math.max(0, Math.min(255, rgba[idx + 2]! + d))
      indexed[p] = nearestPaletteIndex(r >>> 3, g >>> 3, b >>> 3)
    }
  }

  return indexed
}

function lzwEncodeGifPixels(indexed: Uint8Array): Uint8Array {
  const minCodeSize = 8
  const clearCode = 1 << minCodeSize // 256
  const eoiCode = clearCode + 1 // 257

  const out: number[] = [minCodeSize]
  const block = new Uint8Array(255)
  let blockLen = 0

  let bitBuf = 0
  let bitCount = 0

  const flushBlock = () => {
    if (blockLen > 0) {
      out.push(blockLen)
      for (let i = 0; i < blockLen; i++) {
        out.push(block[i]!)
      }
      blockLen = 0
    }
  }

  const writeCode = (code: number, size: number) => {
    bitBuf |= code << bitCount
    bitCount += size
    while (bitCount >= 8) {
      block[blockLen++] = bitBuf & 0xff
      bitBuf >>>= 8
      bitCount -= 8
      if (blockLen === 255) flushBlock()
    }
  }

  const TABLE_SIZE = 5003
  const keys = new Int32Array(TABLE_SIZE)
  const vals = new Int16Array(TABLE_SIZE)

  const resetTable = () => {
    keys.fill(-1)
  }

  let codeSize = minCodeSize + 1
  let nextCode = eoiCode + 1
  resetTable()
  writeCode(clearCode, codeSize)

  if (indexed.length > 0) {
    let prefix = indexed[0]!
    for (let i = 1; i < indexed.length; i++) {
      const k = indexed[i]!
      const combined = (prefix << 8) | k
      let slot = ((prefix << 4) ^ k) % TABLE_SIZE
      if (slot < 0) slot += TABLE_SIZE

      let found = -1
      while (keys[slot]! !== -1) {
        if (keys[slot]! === combined) {
          found = vals[slot]!
          break
        }
        slot = (slot + 1) % TABLE_SIZE
      }

      if (found !== -1) {
        prefix = found
      } else {
        writeCode(prefix, codeSize)
        if (nextCode < 4096) {
          keys[slot] = combined
          vals[slot] = nextCode
          if (nextCode === 1 << codeSize && codeSize < 12) {
            codeSize++
          }
          nextCode++
        } else {
          writeCode(clearCode, codeSize)
          resetTable()
          codeSize = minCodeSize + 1
          nextCode = eoiCode + 1
        }
        prefix = k
      }
    }
    writeCode(prefix, codeSize)
  }

  writeCode(eoiCode, codeSize)
  if (bitCount > 0) {
    block[blockLen++] = bitBuf & 0xff
    bitBuf = 0
    bitCount = 0
  }
  flushBlock()
  out.push(0) // Block terminator

  return new Uint8Array(out)
}

export function encodeGifFrameChunk(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  delayCs: number
): Uint8Array {
  const { palette, hasTransparency } = buildMedianCutPalette(rgba)
  const indexed = quantizeAndDitherFrame(
    rgba,
    width,
    height,
    palette,
    hasTransparency
  )
  const lzw = lzwEncodeGifPixels(indexed)

  // Graphic Control Extension
  const gce = new Uint8Array(8)
  const clampedDelayCs = Math.max(2, Math.round(delayCs))
  gce[0] = 0x21
  gce[1] = 0xf9
  gce[2] = 0x04
  // Store transparency flag (0x01) and default disposal method 1 (0x04);
  // assembleGifStream updates disposal to method 2 (0x08) whenever the next displayed frame has transparency.
  gce[3] = hasTransparency ? 0x05 : 0x04
  new DataView(gce.buffer).setUint16(4, clampedDelayCs, true)
  gce[6] = hasTransparency ? 255 : 0x00
  gce[7] = 0x00

  // Image Descriptor (with 256-entry local color table)
  const imgDesc = new Uint8Array(10)
  const iv = new DataView(imgDesc.buffer)
  imgDesc[0] = 0x2c
  iv.setUint16(1, 0, true)
  iv.setUint16(3, 0, true)
  iv.setUint16(5, width, true)
  iv.setUint16(7, height, true)
  imgDesc[9] = 0x87 // Local Color Table flag + 256 colors

  return concatChunks([gce, imgDesc, palette, lzw])
}

export function assembleGifStream(
  encodedFrames: Uint8Array[],
  width: number,
  height: number,
  loop = true
): Blob {
  if (encodedFrames.length === 0) {
    throw new Error("No frames provided for GIF export.")
  }

  const parts: Uint8Array[] = []

  // Header + Logical Screen Descriptor
  const header = new Uint8Array(13)
  header.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0) // GIF89a
  const hv = new DataView(header.buffer)
  hv.setUint16(6, width, true)
  hv.setUint16(8, height, true)
  header[10] = 0x70 // No GCT, 8-bit color resolution
  header[11] = 0
  header[12] = 0
  parts.push(header)

  // NETSCAPE2.0 loop extension (omit for play-once)
  if (loop) {
    parts.push(
      new Uint8Array([
        0x21, 0xff, 0x0b,
        0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
        0x03, 0x01, 0x00, 0x00, 0x00,
      ])
    )
  }

  for (let i = 0; i < encodedFrames.length; i++) {
    const frameChunk = encodedFrames[i]!
    const nextIdx =
      i + 1 < encodedFrames.length ? i + 1 : loop ? 0 : -1
    const nextHasTransparency =
      nextIdx >= 0 &&
      encodedFrames[nextIdx]!.length >= 8 &&
      encodedFrames[nextIdx]![0] === 0x21 &&
      encodedFrames[nextIdx]![1] === 0xf9 &&
      (encodedFrames[nextIdx]![3]! & 0x01) !== 0

    if (
      frameChunk.length >= 8 &&
      frameChunk[0] === 0x21 &&
      frameChunk[1] === 0xf9
    ) {
      const updatedFlags =
        (frameChunk[3]! & ~0x1c) | (nextHasTransparency ? 0x08 : 0x04)
      if (updatedFlags !== frameChunk[3]) {
        const patchedGce = frameChunk.slice(0, 8)
        patchedGce[3] = updatedFlags
        parts.push(patchedGce, frameChunk.subarray(8))
        continue
      }
    }
    parts.push(frameChunk)
  }

  parts.push(new Uint8Array([0x3b])) // Trailer
  const gifBytes = concatChunks(parts)
  return new Blob([gifBytes.buffer as ArrayBuffer], { type: "image/gif" })
}

export async function encodeGif(
  frames: Array<{ rgba: Uint8ClampedArray; delayMs: number }>,
  width: number,
  height: number,
  options?: {
    loop?: boolean
    onProgress?: (done: number, total: number) => void
    signal?: AbortSignal
  }
): Promise<Blob> {
  if (frames.length === 0) {
    throw new Error("No frames provided for GIF export.")
  }

  const encodedFrames: Uint8Array[] = []
  for (let i = 0; i < frames.length; i++) {
    if (options?.signal?.aborted) {
      throw new DOMException("Export cancelled", "AbortError")
    }
    const frame = frames[i]!
    encodedFrames.push(
      encodeGifFrameChunk(
        frame.rgba,
        width,
        height,
        Math.max(2, Math.round(frame.delayMs / 10))
      )
    )
    options?.onProgress?.(i + 1, frames.length)
    if (i % 2 === 1) {
      await new Promise((r) => setTimeout(r, 0))
    }
  }

  if (options?.signal?.aborted) {
    throw new DOMException("Export cancelled", "AbortError")
  }

  return assembleGifStream(encodedFrames, width, height, options?.loop !== false)
}
