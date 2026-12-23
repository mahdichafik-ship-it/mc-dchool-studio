import { statSync } from 'node:fs'
import { and, eq } from 'drizzle-orm'
import type { getDb } from '../db'
import {
  capturesTable,
  groupCapturesTable,
  groupCaptureFilesTable,
  classesTable,
  imageFilesTable,
  photosTable,
  qrMarkersTable,
  studentsTable,
  settingsTable,
} from '../db/schema.ts'
import {
  getCaptureFileFormat,
  getCaptureFileRole,
  normalizeBaseFilename,
  sourcePairingFileName,
} from './capturePairing.ts'

type DesktopDb = ReturnType<typeof getDb>
type PhotoRow = typeof photosTable.$inferSelect
const PAIR_TIMESTAMP_TOLERANCE_MS = 120_000

interface CaptureFileInput {
  projectId: number
  studentId: number | null
  classId: number | null
  filePath: string
  storedPath: string
  fileName: string
  capturedAt: string
  groupId?: string | null
  /**
   * Explicit renderer drops must never pair a file with another student's
   * capture just because the camera basename and timestamps happen to match.
   * Ordinary watcher imports leave this unset to preserve their legacy
   * basename/timestamp pairing behavior.
   */
  strictStudentOwnership?: boolean
  /** Student hint used only to prevent strict cross-student pairing. */
  pairingStudentId?: number | null
}

function timestampMs(value: string): number {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function sameCaptureWindow(capturedAt: string, candidateAt: string): boolean {
  const incoming = timestampMs(capturedAt)
  const candidate = timestampMs(candidateAt)
  return incoming === 0 || candidate === 0 || Math.abs(incoming - candidate) <= PAIR_TIMESTAMP_TOLERANCE_MS
}

function getCaptureFiles(db: DesktopDb, captureId: number) {
  return db.select().from(imageFilesTable).where(eq(imageFilesTable.captureId, captureId)).all()
}

function findDuplicateFile(db: DesktopDb, sourcePath: string) {
  return db
    .select({ captureId: imageFilesTable.captureId })
    .from(imageFilesTable)
    .where(eq(imageFilesTable.sourcePath, sourcePath))
    .get()
}

function provisionalPairingStudentId(db: DesktopDb, captureId: number): number | null {
  const row = db
    .select()
    .from(settingsTable)
    .where(eq(settingsTable.key, `provisional_capture_student:${captureId}`))
    .get()
  if (!row) return null
  const value = Number(row.value)
  return Number.isInteger(value) ? value : null
}
function findPairCandidate(db: DesktopDb, input: CaptureFileInput) {
  const role = getCaptureFileRole(input.fileName)
  if (!role) return undefined

  return db
    .select()
    .from(capturesTable)
    .where(and(
      eq(capturesTable.projectId, input.projectId),
      eq(capturesTable.baseFilename, normalizeBaseFilename(input.fileName)),
    ))
    .all()
    .map((capture) => ({ capture, files: getCaptureFiles(db, capture.id) }))
    .filter(({ capture, files }) =>
      !isPairingQuarantined(db, capture.id)
      && sameCaptureWindow(input.capturedAt, capture.capturedAt)
      && (input.groupId === undefined || capture.groupId === input.groupId)
       && (
         !input.strictStudentOwnership
         || capture.studentId === (input.pairingStudentId ?? input.studentId)
         || (
           capture.studentId === null
           && provisionalPairingStudentId(db, capture.id)
             === (input.pairingStudentId ?? input.studentId)
         )
       )
      && !files.some((file) => file.fileRole === role),
    )
    .sort((a, b) => timestampMs(b.capture.capturedAt) - timestampMs(a.capture.capturedAt))[0]
}

/**
 * Resolve the immutable assignment of a JPEG/RAW pair before the incoming
 * file is copied to a destination. This matters when a delayed RAW arrives
 * after the photographer changes the active roster target: basename/timestamp
 * pairing may identify an earlier JPEG whose student must own both files.
 */
export function findCapturePairAssignment(
  db: DesktopDb,
  input: Pick<CaptureFileInput, 'projectId' | 'studentId' | 'fileName' | 'capturedAt' | 'groupId' | 'strictStudentOwnership'>,
): { captureId: number; studentId: number | null; classId: number | null } | undefined {
  const candidate = findPairCandidate(db, {
    ...input,
    classId: null,
    filePath: '',
    storedPath: '',
  })
  if (!candidate) return undefined
  return {
    captureId: candidate.capture.id,
    studentId: candidate.capture.studentId,
    classId: candidate.capture.classId,
  }
}

/** Persist a group JPEG/RAW without creating a legacy student photo row. */
export function recordGroupCapture(db: DesktopDb, input: CaptureFileInput & { groupId: string }): {
  kind: 'created' | 'paired' | 'duplicate'; captureId: number
} {
  const duplicate = findDuplicateFile(db, input.filePath)
  if (duplicate) return { kind: 'duplicate', captureId: duplicate.captureId }
  const candidate = findPairCandidate(db, input)
  if (candidate) {
    insertImageFile(db, candidate.capture.id, input)
    const files = getCaptureFiles(db, candidate.capture.id)
    db.update(capturesTable).set({ pairingStatus: statusForFiles(files), updatedAt: input.capturedAt })
      .where(eq(capturesTable.id, candidate.capture.id)).run()
    const groupCapture = db.select().from(groupCapturesTable).where(eq(groupCapturesTable.captureKey, candidate.capture.captureKey)).get()
    if (groupCapture) {
      db.insert(groupCaptureFilesTable).values({
        captureId: groupCapture.id, fileRole: getCaptureFileRole(input.fileName)!,
        fileFormat: getCaptureFileFormat(input.fileName), originalFilename: input.fileName,
        storedPath: input.storedPath, sourcePath: input.filePath, createdAt: input.capturedAt,
      }).onConflictDoNothing().run()
      db.update(groupCapturesTable).set({ pairingStatus: statusForFiles(files), updatedAt: input.capturedAt })
        .where(eq(groupCapturesTable.id, groupCapture.id)).run()
    }
    return { kind: 'paired', captureId: candidate.capture.id }
  }
  const role = getCaptureFileRole(input.fileName)
  if (!role) throw new Error(`Unsupported capture file type: ${input.fileName}`)
  const capture = db.insert(capturesTable).values({
    captureKey: ['group', input.projectId, input.groupId, normalizeBaseFilename(input.fileName), input.capturedAt, input.filePath]
      .map((part) => encodeURIComponent(String(part))).join(':'),
    projectId: input.projectId, studentId: null, classId: input.classId, groupId: input.groupId,
    baseFilename: normalizeBaseFilename(input.fileName), capturedAt: input.capturedAt,
    assignmentLocked: true, pairingStatus: role === 'JPEG' ? 'jpeg_only' : 'raw_only',
    aspectRatio: '7:5',
    createdAt: input.capturedAt, updatedAt: input.capturedAt,
  }).returning().get()
  insertImageFile(db, capture.id, input)
  const groupRow = db.insert(groupCapturesTable).values({
    captureKey: capture.captureKey, projectId: input.projectId, classId: input.classId,
    groupId: Number(input.groupId), baseFilename: capture.baseFilename, capturedAt: input.capturedAt,
    pairingStatus: capture.pairingStatus, createdAt: input.capturedAt, updatedAt: input.capturedAt,
  }).onConflictDoNothing().returning().get()
  if (groupRow) db.insert(groupCaptureFilesTable).values({
    captureId: groupRow.id, fileRole: role, fileFormat: getCaptureFileFormat(input.fileName),
    originalFilename: input.fileName, storedPath: input.storedPath, sourcePath: input.filePath,
    createdAt: input.capturedAt,
  }).onConflictDoNothing().run()
  return { kind: 'created', captureId: capture.id }
}

function statusForFiles(files: Array<{ fileRole: 'JPEG' | 'RAW' }>) {
  const hasJpeg = files.some((file) => file.fileRole === 'JPEG')
  const hasRaw = files.some((file) => file.fileRole === 'RAW')
  if (hasJpeg && hasRaw) return 'complete' as const
  if (hasJpeg) return 'jpeg_only' as const
  if (hasRaw) return 'raw_only' as const
  return 'unpaired' as const
}

function insertImageFile(db: DesktopDb, captureId: number, input: CaptureFileInput): void {
  const fileRole = getCaptureFileRole(input.fileName)
  if (!fileRole) throw new Error(`Unsupported capture file type: ${input.fileName}`)
  const fileSize = (() => {
    try {
      return statSync(input.filePath).size
    } catch {
      return null
    }
  })()

  db.insert(imageFilesTable).values({
    captureId,
    fileRole,
    fileFormat: getCaptureFileFormat(input.fileName),
    originalFilename: input.fileName,
    storedPath: input.storedPath,
    sourcePath: input.filePath,
    fileSize,
    importTime: input.capturedAt,
    createdAt: input.capturedAt,
  }).run()
}

/**
 * Returns true when this source path has already been persisted. This check
 * survives watcher restarts, unlike the per-session seenPaths set.
 */
export function hasProcessedCaptureSource(db: DesktopDb, sourcePath: string): boolean {
  return Boolean(findDuplicateFile(db, sourcePath)
    || db.select().from(settingsTable)
      .where(eq(settingsTable.key, `discarded_capture_source:${sourcePath}`)).get())
}

export interface QrMarkerInput {
  projectId: number
  studentId: number
  filePath: string
  fileName: string
  sourcePath: string
  capturedAt: string
  cameraId?: string
  receivedAt?: string
}

export function hasProcessedQrMarkerSource(db: DesktopDb, sourcePath: string): boolean {
  return Boolean(
    db
      .select({ id: qrMarkersTable.id })
      .from(qrMarkersTable)
      .where(eq(qrMarkersTable.sourcePath, sourcePath))
      .get(),
  )
}

export function recordQrMarker(
  db: DesktopDb,
  input: QrMarkerInput,
): { kind: 'created' | 'duplicate'; marker: typeof qrMarkersTable.$inferSelect } {
  const existing = db
    .select()
    .from(qrMarkersTable)
    .where(eq(qrMarkersTable.sourcePath, input.sourcePath))
    .get()
  if (existing) return { kind: 'duplicate', marker: existing }

  const marker = db.insert(qrMarkersTable).values({
    ...input,
    createdAt: input.capturedAt,
    receivedAt: input.receivedAt ?? new Date().toISOString(),
  }).returning().get()
  return { kind: 'created', marker }
}

/**
 * Persist a RAW file without creating a legacy photo row. If a JPEG capture
 * already exists, the RAW is attached to it; otherwise the RAW creates the
 * capture and locks the first file's assignment.
 */
export function recordRawCapture(db: DesktopDb, input: CaptureFileInput): {
  kind: 'created' | 'paired' | 'duplicate'
  captureId: number
} {
  const duplicate = findDuplicateFile(db, input.filePath)
  if (duplicate) return { kind: 'duplicate', captureId: duplicate.captureId }

  const candidate = findPairCandidate(db, input)
  if (candidate) {
    insertImageFile(db, candidate.capture.id, input)
    const files = getCaptureFiles(db, candidate.capture.id)
    db.update(capturesTable)
      .set({
        pairingStatus: statusForFiles(files),
        updatedAt: input.capturedAt,
      })
      .where(eq(capturesTable.id, candidate.capture.id))
      .run()
    return { kind: 'paired', captureId: candidate.capture.id }
  }

  const capture = db.insert(capturesTable).values({
    captureKey: [
      'capture',
      input.projectId,
      normalizeBaseFilename(input.fileName),
      input.capturedAt,
      input.filePath,
    ].map((part) => encodeURIComponent(String(part))).join(':'),
    projectId: input.projectId,
    studentId: input.studentId,
    classId: input.classId,
    baseFilename: normalizeBaseFilename(input.fileName),
    capturedAt: input.capturedAt,
    assignmentLocked: true,
    pairingStatus: 'raw_only',
    aspectRatio: input.groupId ? '7:5' : 'original',
    createdAt: input.capturedAt,
    updatedAt: input.capturedAt,
  }).returning().get()
  insertImageFile(db, capture.id, input)
  if (input.pairingStudentId !== null && input.pairingStudentId !== undefined) {
    db.insert(settingsTable)
      .values({
        key: `provisional_capture_student:${capture.id}`,
        value: String(input.pairingStudentId),
      })
      .onConflictDoUpdate({
        target: settingsTable.key,
        set: { value: String(input.pairingStudentId) },
      })
      .run()
  }
  return { kind: 'created', captureId: capture.id }
}

/**
 * Mirror the current one-file photo record into the capture model.
 *
 * The legacy row remains the compatibility record used by the existing
 * gallery, upload, deletion, and retirement flows. This adapter gives each
 * newly processed JPEG a capture/file representation while the legacy gallery
 * and upload flows remain the compatibility surface.
 */
export function mirrorPhotoAsCapture(
  db: DesktopDb,
  photo: PhotoRow,
  sourcePath = photo.filePath,
  options: { strictStudentOwnership?: boolean } = {},
): void {
  const existing = db
    .select()
    .from(capturesTable)
    .where(eq(capturesTable.legacyPhotoId, photo.id))
    .get()
  if (existing) return

  const role = getCaptureFileRole(photo.fileName)
  if (role !== 'JPEG') return
  const sourceFileName = sourcePairingFileName(sourcePath)

  const student = photo.studentId === null
    ? undefined
    : db.select().from(studentsTable).where(eq(studentsTable.id, photo.studentId)).get()
  const classRow = student
    ? db.select().from(classesTable).where(eq(classesTable.id, student.classId)).get()
    : undefined
  const fileSize = (() => {
    try {
      return statSync(photo.filePath).size
    } catch {
      return null
    }
  })()

  const candidate = findPairCandidate(db, {
    projectId: photo.projectId,
    studentId: photo.studentId,
    groupId: null,
    classId: classRow?.id ?? null,
    filePath: sourcePath,
    storedPath: photo.filePath,
    fileName: sourceFileName,
    capturedAt: photo.capturedAt,
    strictStudentOwnership: options.strictStudentOwnership,
  })

  if (candidate) {
    db.update(capturesTable)
      .set({
        legacyPhotoId: photo.id,
        ...(candidate.capture.studentId === null
          ? {
              studentId: photo.studentId,
              classId: classRow?.id ?? null,
            }
          : {}),
        updatedAt: photo.createdAt,
        pairingStatus: statusForFiles([...candidate.files, { fileRole: 'JPEG' }]),
      })
      .where(eq(capturesTable.id, candidate.capture.id))
      .run()
    db.delete(settingsTable)
      .where(eq(settingsTable.key, `provisional_capture_student:${candidate.capture.id}`))
      .run()
    db.insert(imageFilesTable).values({
      captureId: candidate.capture.id,
      fileRole: role,
      fileFormat: getCaptureFileFormat(sourceFileName),
      originalFilename: sourceFileName,
      storedPath: photo.filePath,
      sourcePath,
      fileSize,
      importTime: photo.createdAt,
      uploadStatus: photo.uploadStatus,
      fileUrl: photo.fileUrl,
      createdAt: photo.createdAt,
    }).run()
    return
  }

  const capture = db.insert(capturesTable).values({
    captureKey: `legacy-photo:${photo.id}`,
    projectId: photo.projectId,
    studentId: photo.studentId,
    classId: classRow?.id ?? null,
    baseFilename: normalizeBaseFilename(sourceFileName),
    capturedAt: photo.capturedAt,
    assignmentLocked: true,
    pairingStatus: photo.isMatched ? 'jpeg_only' : 'unpaired',
    legacyPhotoId: photo.id,
    createdAt: photo.createdAt,
    updatedAt: photo.createdAt,
  }).returning().get()

  db.insert(imageFilesTable).values({
    captureId: capture.id,
    fileRole: role,
    fileFormat: getCaptureFileFormat(sourceFileName),
    originalFilename: sourceFileName,
    storedPath: photo.filePath,
    sourcePath,
    fileSize,
    importTime: photo.createdAt,
    uploadStatus: photo.uploadStatus,
    fileUrl: photo.fileUrl,
    createdAt: photo.createdAt,
  }).run()
}

/**
 * Reconcile legacy photo rows with the capture model.
 *
 * This is intentionally safe to run whenever a gallery or summary is loaded:
 * mirrorPhotoAsCapture is idempotent and never moves or deletes photo files.
 */
export function reconcileLegacyPhotosAsCaptures(
  db: DesktopDb,
  photos: PhotoRow[],
  mirror: (db: DesktopDb, photo: PhotoRow, sourcePath?: string) => void = mirrorPhotoAsCapture,
): void {
  for (const photo of photos) mirror(db, photo)
}

function isPairingQuarantined(db: DesktopDb, captureId: number): boolean {
  return Boolean(db
    .select()
    .from(settingsTable)
    .where(eq(settingsTable.key, `quarantined_capture_pair:${captureId}`))
    .get())
}
