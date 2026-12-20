import jsQR from 'jsqr'
import sharp from 'sharp'

export interface QrResult {
  studentId: string
  firstName?: string
  lastName?: string
  projectName?: string
  className?: string
  raw: string
}

export interface QrImageInspection {
  result: QrResult | null
  possibleQrSlate: boolean
}

const MAX_QR_SCAN_EDGE = 1_600
const MAX_QR_CANDIDATE_EDGE = 720
const MAX_QR_CANDIDATE_ROWS = 360

interface RgbaImage {
  data: Buffer
  width: number
  height: number
}

interface FinderPoint {
  x: number
  y: number
  moduleSize: number
}

function decodeBitmap(image: RgbaImage): QrResult | null {
  const { data, width, height } = image
  const uint8Data = new Uint8ClampedArray(
    data.buffer,
    data.byteOffset,
    data.byteLength,
  )

  const decoded = jsQR(uint8Data, width, height, {
    inversionAttempts: 'attemptBoth',
  })
  return decoded ? parseQrData(decoded.data) : null
}

async function rgbaImage(pipeline: sharp.Sharp): Promise<RgbaImage> {
  const { data, info } = await pipeline
    .raw()
    .toBuffer({ resolveWithObject: true })
  if (info.channels === 4) return { data, width: info.width, height: info.height }

  const rgba = Buffer.allocUnsafe(info.width * info.height * 4)
  for (let sourceOffset = 0, targetOffset = 0; sourceOffset < data.length; sourceOffset += info.channels, targetOffset += 4) {
    if (info.channels === 1 || info.channels === 2) {
      rgba[targetOffset] = data[sourceOffset]
      rgba[targetOffset + 1] = data[sourceOffset]
      rgba[targetOffset + 2] = data[sourceOffset]
      rgba[targetOffset + 3] = info.channels === 2 ? data[sourceOffset + 1] : 255
      continue
    }
    rgba[targetOffset] = data[sourceOffset]
    rgba[targetOffset + 1] = data[sourceOffset + 1]
    rgba[targetOffset + 2] = data[sourceOffset + 2]
    rgba[targetOffset + 3] = 255
  }
  return { data: rgba, width: info.width, height: info.height }
}

function centerCrop(
  width: number,
  height: number,
  ratio: number,
): { left: number; top: number; width: number; height: number } {
  const cropWidth = Math.max(1, Math.round(width * ratio))
  const cropHeight = Math.max(1, Math.round(height * ratio))
  return {
    left: Math.round((width - cropWidth) / 2),
    top: Math.round((height - cropHeight) / 2),
    width: cropWidth,
    height: cropHeight,
  }
}

async function enhancedQrScanVariants(normalizedBuffer: Buffer, width: number, height: number): Promise<RgbaImage[]> {
  if (width < 240 || height < 240) return []

  const focus = centerCrop(width, height, 0.66)
  const center = centerCrop(width, height, 0.8)
  // Screen refresh patterns and glare can flatten a QR's black/white levels.
  // These bounded crops recover the photographed display without rerunning
  // JavaScript QR decoding over the original multi-megapixel JPEG.
  return [
    await rgbaImage(sharp(normalizedBuffer).greyscale().threshold(120)),
    await rgbaImage(sharp(normalizedBuffer).greyscale().linear(1.25, -30)),
    await rgbaImage(sharp(normalizedBuffer).extract(center).greyscale().linear(1.25, -30)),
    await rgbaImage(sharp(normalizedBuffer).extract(focus).greyscale().linear(1.45, -48)),
    await rgbaImage(sharp(normalizedBuffer).extract(focus).greyscale().linear(1.45, -48).threshold(150)),
  ]
}

function finderRatioMatches(runs: number[]): boolean {
  if (runs.length < 5) return false
  const unit = runs.slice(0, 5).reduce((sum, length) => sum + length, 0) / 7
  if (unit < 1) return false
  return runs[0] >= unit * 0.45 && runs[0] <= unit * 1.7
    && runs[1] >= unit * 0.45 && runs[1] <= unit * 1.7
    && runs[2] >= unit * 2 && runs[2] <= unit * 4
    && runs[3] >= unit * 0.45 && runs[3] <= unit * 1.7
    && runs[4] >= unit * 0.45 && runs[4] <= unit * 1.7
}

/**
 * A finder-pattern check is only a conservative review signal, not a decoder.
 * It helps hold a damaged QR slate and the following photos instead of
 * silently assigning that slate to the previous student.
 */
function possibleQrSlate(image: RgbaImage): boolean {
  const { data, width, height } = image
  if (width < 80 || height < 80) return false

  const rowStep = Math.max(1, Math.floor(height / MAX_QR_CANDIDATE_ROWS))
  const points: FinderPoint[] = []
  for (let y = 0; y < height; y += rowStep) {
    const runs: number[] = []
    const runStarts: number[] = []
    const runValues: number[] = []
    let previous = -1
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4
      const luminance = (data[offset] * 299 + data[offset + 1] * 587 + data[offset + 2] * 114) / 1000
      const value = luminance < 128 ? 1 : 0
      if (value !== previous) {
        runs.push(1)
        runStarts.push(x)
        runValues.push(value)
        previous = value
      } else {
        runs[runs.length - 1]++
      }
    }

    for (let index = 0; index + 4 < runs.length; index++) {
      if (runValues[index] !== 1 || !finderRatioMatches(runs.slice(index, index + 5))) continue
      const moduleSize = runs.slice(index, index + 5).reduce((sum, length) => sum + length, 0) / 7
      points.push({
        x: runStarts[index] + runs[index] + runs[index + 1] + runs[index + 2] / 2,
        y,
        moduleSize,
      })
    }
  }

  const clusters: FinderPoint[][] = []
  for (const point of points) {
    const cluster = clusters.find((candidate) => {
      const center = candidate[0]
      return Math.abs(center.x - point.x) <= Math.max(center.moduleSize, point.moduleSize) * 2
        && Math.abs(center.y - point.y) <= Math.max(center.moduleSize, point.moduleSize) * 2
        && Math.min(center.moduleSize, point.moduleSize) / Math.max(center.moduleSize, point.moduleSize) >= 0.55
    })
    if (cluster) cluster.push(point)
    else clusters.push([point])
  }

  const centers = clusters
    .filter((cluster) => cluster.length >= 3)
    .map((cluster) => ({
      x: cluster.reduce((sum, point) => sum + point.x, 0) / cluster.length,
      y: cluster.reduce((sum, point) => sum + point.y, 0) / cluster.length,
      moduleSize: cluster.reduce((sum, point) => sum + point.moduleSize, 0) / cluster.length,
    }))
  for (let first = 0; first < centers.length; first++) {
    for (let second = first + 1; second < centers.length; second++) {
      for (let third = second + 1; third < centers.length; third++) {
        const triangle = [centers[first], centers[second], centers[third]]
        const distances = [
          Math.hypot(triangle[0].x - triangle[1].x, triangle[0].y - triangle[1].y),
          Math.hypot(triangle[0].x - triangle[2].x, triangle[0].y - triangle[2].y),
          Math.hypot(triangle[1].x - triangle[2].x, triangle[1].y - triangle[2].y),
        ].sort((a, b) => a - b)
        const moduleSize = triangle.reduce((sum, point) => sum + point.moduleSize, 0) / 3
        if (distances[0] < moduleSize * 7 || distances[1] / distances[0] > 1.8) continue
        const longest = distances[2]
        if (Math.abs(distances[0] ** 2 + distances[1] ** 2 - longest ** 2) / (2 * distances[0] * distances[1]) > 0.45) {
          continue
        }
        return true
      }
    }
  }
  return false
}

export async function inspectQrImage(
  filePath: string,
  sourceBuffer?: Buffer,
): Promise<QrImageInspection> {
  try {
    const source: string | Buffer = sourceBuffer ? Buffer.from(sourceBuffer) : filePath
    // libvips applies EXIF orientation and downsizes before QR analysis. This
    // avoids decoding 12MP camera JPEGs repeatedly in a CPU-heavy JS pipeline.
    const normalizedBuffer = await sharp(source)
      .rotate()
      .resize({
        width: MAX_QR_SCAN_EDGE,
        height: MAX_QR_SCAN_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 92 })
      .toBuffer()
    const normalized = await rgbaImage(sharp(normalizedBuffer))
    const direct = decodeBitmap(normalized)
    if (direct) return { result: direct, possibleQrSlate: true }

    const longestCandidateEdge = Math.max(normalized.width, normalized.height)
    const candidateScale = Math.min(1, MAX_QR_CANDIDATE_EDGE / longestCandidateEdge)
    const candidateBuffer = await sharp(normalizedBuffer)
      .resize({
        width: Math.max(1, Math.round(normalized.width * candidateScale)),
        height: Math.max(1, Math.round(normalized.height * candidateScale)),
        fit: 'inside',
      })
      .png()
      .toBuffer()
    const candidate = await rgbaImage(sharp(candidateBuffer))
    // A quick finder-pattern scan avoids expensive contrast and rotation passes
    // on ordinary portraits. Check both axes so sideways QR slates are held for
    // review instead of accidentally inheriting the previous student's ID.
    const candidateRotated = await rgbaImage(sharp(candidateBuffer).rotate(90))
    const hasQrCandidate = possibleQrSlate(candidate) || possibleQrSlate(candidateRotated)
    if (!hasQrCandidate) return { result: null, possibleQrSlate: false }

    for (const variant of await enhancedQrScanVariants(normalizedBuffer, normalized.width, normalized.height)) {
      const result = decodeBitmap(variant)
      if (result) return { result, possibleQrSlate: true }
    }
    for (const rotation of [90, 180, 270]) {
      const rotated = await rgbaImage(
        sharp(normalizedBuffer).rotate(rotation).greyscale().linear(1.25, -30),
      )
      const result = decodeBitmap(rotated)
      if (result) return { result, possibleQrSlate: true }
    }
    return { result: null, possibleQrSlate: true }
  } catch (err) {
    console.error('QR read error for', filePath, err)
    return { result: null, possibleQrSlate: false }
  }
}

export async function readQrFromImage(
  filePath: string,
  sourceBuffer?: Buffer,
): Promise<QrResult | null> {
  return (await inspectQrImage(filePath, sourceBuffer)).result
}

function parseQrData(raw: string): QrResult | null {
  raw = raw.trim()
  if (!raw) return null

  // JSON format: {"project":"...","class":"...","firstName":"...","lastName":"...","studentId":"..."}
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed.studentId) {
        return {
          studentId: String(parsed.studentId),
          firstName: parsed.firstName,
          lastName: parsed.lastName,
          projectName: parsed.project,
          className: parsed.class,
          raw,
        }
      }
    } catch {
      // fall through to simple format
    }
  }

  // Simple format: firstName.lastName.studentId
  const parts = raw.split('.')
  if (parts.length >= 3) {
    const studentId = parts[parts.length - 1]
    const lastName = parts[parts.length - 2]
    const firstName = parts.slice(0, parts.length - 2).join('.')
    return { studentId, firstName, lastName, raw }
  }

  // Last resort: treat whole string as student ID
  return { studentId: raw, raw }
}

export async function generateThumbnail(filePath: string, size = 300): Promise<string | null> {
  try {
    const thumbnail = await sharp(filePath)
      .rotate()
      .resize(size, size, { fit: 'cover' })
      .jpeg({ quality: 82 })
      .toBuffer()
    return `data:image/jpeg;base64,${thumbnail.toString('base64')}`
  } catch {
    return null
  }
}
