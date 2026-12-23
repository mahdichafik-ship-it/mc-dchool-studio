import { constants, existsSync } from 'node:fs'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { basename, join, parse } from 'node:path'
import { and, eq } from 'drizzle-orm'
import type { getDb } from '../db'
import { classesTable, photosTable, projectsTable, studentsTable } from '../db/schema.ts'
import {
  extractStudentReference,
  formatStudentFolderName,
  formatStudentPhotoName,
  formatUnifiedStudentPhotoName,
} from './photoFileNaming.ts'
import { mirrorPhotoAsCapture } from './captureRepository.ts'
import { markImagePipeline } from './imagePipelineDiagnostics.ts'
import { getPersonPhotoFolder, getUnassignedPhotoFolder } from './projectPhotoStorage.ts'

type DesktopDb = ReturnType<typeof getDb>
type ProjectRow = typeof projectsTable.$inferSelect
type ClassRow = typeof classesTable.$inferSelect
type StudentRow = typeof studentsTable.$inferSelect
type PhotoRow = typeof photosTable.$inferSelect

export interface WatchedPhotoStore {
  findProject(projectId: number): ProjectRow | undefined
  listStudents(projectId: number): StudentRow[]
  findStudent(projectId: number, generatedStudentId: string): StudentRow | undefined
  findClass(classId: number): ClassRow | undefined
  insertPhoto(photo: typeof photosTable.$inferInsert): PhotoRow
}

export function createWatchedPhotoStore(
  db: DesktopDb,
  sourcePath?: string,
  options: { strictStudentOwnership?: boolean } = {},
): WatchedPhotoStore {
  return {
    findProject: (projectId) =>
      db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get(),
    listStudents: (projectId) =>
      db.select().from(studentsTable).where(eq(studentsTable.projectId, projectId)).all(),
    findStudent: (projectId, generatedStudentId) =>
      db
        .select()
        .from(studentsTable)
        .where(eq(studentsTable.projectId, projectId))
        .all()
        .find((student) =>
          student.generatedStudentId.trim().toLocaleLowerCase()
            === generatedStudentId.trim().toLocaleLowerCase()),
    findClass: (classId) =>
      db.select().from(classesTable).where(eq(classesTable.id, classId)).get(),
    insertPhoto: (photo) => {
      const saved = db.insert(photosTable).values(photo).returning().get()
      mirrorPhotoAsCapture(db, saved, sourcePath ?? saved.filePath, {
        strictStudentOwnership: options.strictStudentOwnership,
      })
      return saved
    },
  }
}

export interface WatchedPhotoQrResult {
  studentId: string
}

export interface WatchedPhotoProcessorOptions {
  store: WatchedPhotoStore
  photosDir: string
  readQr: (filePath: string, sourceBuffer?: Buffer) => Promise<WatchedPhotoQrResult | null>
  sourceBuffer?: Buffer
  targetStudentId?: number | null
  capturedAt?: string
  diagnosticId?: string
  deferPersistence?: boolean
  onPreviewReady?: (context: {
    filePath: string
    fileName: string
    capturedAt: string
    student: StudentRow
    sourceBuffer?: Buffer
  }) => Promise<string | null> | string | null
}

export type WatchedPhotoResult =
  | {
      kind: 'matched'
      photo: typeof photosTable.$inferSelect
      student: typeof studentsTable.$inferSelect
      thumbnailData?: string | null
    }
  | {
      kind: 'matched-pending'
      student: typeof studentsTable.$inferSelect
      thumbnailData?: string | null
      persist: () => Promise<typeof photosTable.$inferSelect>
    }
  | {
      kind: 'unmatched'
      filePath: string
      fileName: string
      reason: string
    }

function now() {
  return new Date().toISOString()
}

function safeFolderName(value: string): string {
  return value.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').slice(0, 120) || 'Unknown'
}

function nextAvailableFileName(destinationDirs: string[], fileName: string): string {
  const isAvailable = (candidate: string) =>
    destinationDirs.every((directory) => !existsSync(join(directory, candidate)))
  if (isAvailable(fileName)) return fileName

  const parsed = parse(fileName)
  let suffix = 2
  let candidate = `${parsed.name}-${suffix}${parsed.ext}`
  while (!isAvailable(candidate)) {
    suffix++
    candidate = `${parsed.name}-${suffix}${parsed.ext}`
  }
  return candidate
}

async function saveUnmatchedPhoto(
  store: WatchedPhotoStore,
  project: ProjectRow,
  photosDir: string,
  filePath: string,
  fileName: string,
  capturedAt: string,
  reason: string,
  sourceBuffer?: Buffer,
): Promise<WatchedPhotoResult> {
  let storedPath = filePath
  let storedFileName = fileName
  if (project.photoStoragePolicyVersion === 2) {
    const destinationDir = getUnassignedPhotoFolder(photosDir, project)
    storedFileName = nextAvailableFileName([destinationDir], fileName)
    storedPath = join(destinationDir, storedFileName)
    await mkdir(destinationDir, { recursive: true })
    if (sourceBuffer) await writeFile(storedPath, Buffer.from(sourceBuffer), { flag: 'wx' })
    else await copyFile(filePath, storedPath, constants.COPYFILE_EXCL)
  }
  store.insertPhoto({
    projectId: project.id,
    studentId: null,
    filePath: storedPath,
    fileName: storedFileName,
    capturedAt,
    isMatched: false,
  })

  return {
    kind: 'unmatched',
    filePath: storedPath,
    fileName: storedFileName,
    reason,
  }
}

interface MatchedPhotoPersistenceContext {
  project: ProjectRow
  student: StudentRow
  classRow: ClassRow | undefined
  filePath: string
  fileName: string
  capturedAt: string
  sourceBuffer?: Buffer
}

export async function persistMatchedPhoto(
  store: WatchedPhotoStore,
  photosDir: string,
  context: MatchedPhotoPersistenceContext,
  diagnosticId?: string,
): Promise<PhotoRow> {
  const destDir = context.project.photoStoragePolicyVersion === 2
    ? getPersonPhotoFolder(
      photosDir,
      context.project,
      context.classRow?.className ?? 'Unassigned Class',
      context.student,
    )
    : join(
      photosDir,
      safeFolderName(context.project.schoolName),
      safeFolderName(context.classRow?.className ?? 'Unassigned Class'),
      safeFolderName(
        formatStudentFolderName(
          context.student.firstName,
          context.student.lastName,
          context.student.generatedStudentId,
        ),
      ),
    )
  const outputFileName = nextAvailableFileName([destDir], context.fileName)
  await mkdir(destDir, { recursive: true })
  const destPath = join(destDir, outputFileName)
  markImagePipeline(diagnosticId, 'file move started', `destination=${destPath} mode=async-copy`)
  if (context.sourceBuffer) {
    // Persist the same snapshot that was decoded for validation/preview. The
    // camera path may already have been replaced by the time persistence runs.
    await writeFile(destPath, Buffer.from(context.sourceBuffer), { flag: 'wx' })
  } else {
    await copyFile(context.filePath, destPath, constants.COPYFILE_EXCL)
  }
  markImagePipeline(diagnosticId, 'file move complete', `destination=${destPath} mode=async-copy`)

  markImagePipeline(diagnosticId, 'database write started', `file=${context.fileName}`)
  const photo = store.insertPhoto({
    projectId: context.project.id,
    studentId: context.student.id,
    filePath: destPath,
    fileName: outputFileName,
    capturedAt: context.capturedAt,
    isMatched: true,
  })
  markImagePipeline(diagnosticId, 'database write complete', `photo=${photo.id}`)
  return photo
}

/**
 * Process one file discovered by the Smart Shooter watcher.
 *
 * JPEG source bytes are snapshotted by the watcher after stability checks.
 * Matching, QR fallback, preview generation, and persistence use that
 * snapshot; the watch-folder path is never moved, renamed, or deleted.
 */
export async function processWatchedPhoto(
  projectId: number,
  filePath: string,
  {
    store,
    photosDir,
    readQr,
    sourceBuffer,
    targetStudentId = null,
    capturedAt,
    diagnosticId,
    onPreviewReady,
    deferPersistence = false,
  }: WatchedPhotoProcessorOptions,
): Promise<WatchedPhotoResult> {
  const fileName = basename(filePath)
  const project = store.findProject(projectId)
  if (!project) throw new Error(`Project ${projectId} not found`)

  const knownStudents = store.listStudents(projectId)
  const filenameReference = extractStudentReference(
    fileName,
    knownStudents.map((student) => student.generatedStudentId),
  )
  // An in-app student selection is authoritative. Smart Shooter's filename
  // remains the fallback only when no student was selected in the app.
  const qrResult = filenameReference || targetStudentId !== null
    ? null
    : await readQr(filePath, sourceBuffer)
  const reference = targetStudentId !== null
    ? null
    : filenameReference ?? qrResult?.studentId

  if (!reference && targetStudentId === null) {
    return saveUnmatchedPhoto(
      store, project, photosDir, filePath, fileName, capturedAt ?? now(),
      'No QR code detected', sourceBuffer,
    )
  }

  // The ID lookup is scoped to this project so an ID from another project
  // cannot accidentally assign a photo to the wrong student.
  const student = targetStudentId !== null
    ? store.listStudents(projectId).find((candidate) => candidate.id === targetStudentId)
    : reference
      ? store.findStudent(projectId, reference)
      : undefined

  markImagePipeline(
    diagnosticId,
    'student lookup complete',
    `reference=${reference ?? 'none'} student=${student?.id ?? 'none'} file=${fileName}`,
  )

  if (!student) {
    return saveUnmatchedPhoto(
      store,
      project,
      photosDir,
      filePath,
      fileName,
      capturedAt ?? now(),
      reference
        ? `Student ID "${reference}" not found in this project`
        : `Selected student "${targetStudentId}" was not found in this project`,
      sourceBuffer,
    )
  }

  const effectiveCapturedAt = capturedAt ?? now()
  const destinationFileName = project.photoStoragePolicyVersion === 2
    ? formatUnifiedStudentPhotoName(
      student.firstName, student.lastName, student.generatedStudentId, fileName,
    )
    : formatStudentPhotoName(
      student.firstName,
      student.lastName,
      student.generatedStudentId,
      fileName,
    )
  markImagePipeline(
    diagnosticId,
    'student assigned',
    `student=${student.id} file=${fileName}`,
  )
  const thumbnailData = await onPreviewReady?.({
    filePath,
    fileName: destinationFileName,
    capturedAt: effectiveCapturedAt,
    student,
    sourceBuffer,
  })

  const context = {
    project,
    student,
    classRow: store.findClass(student.classId),
    filePath,
    fileName: destinationFileName,
    capturedAt: effectiveCapturedAt,
    sourceBuffer,
  }
  if (deferPersistence) {
    return {
      kind: 'matched-pending',
      student,
      thumbnailData,
      persist: () => persistMatchedPhoto(store, photosDir, context, diagnosticId),
    }
  }

  const photo = await persistMatchedPhoto(store, photosDir, context, diagnosticId)
  return { kind: 'matched', photo, student, thumbnailData }
}