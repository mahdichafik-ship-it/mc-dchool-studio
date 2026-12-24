import { assertManagedPhotoDestination, getManagedPersonPhotoFolder } from '../lib/projectPhotoStorage'
import { formatUnifiedStudentPhotoName } from '../lib/photoFileNaming'
import { BrowserWindow, app, dialog, ipcMain } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { constants as fsConstants } from 'node:fs'
import {
  copyFile,
  mkdir,
  readdir,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises'
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path'
import { and, eq } from 'drizzle-orm'
import { exiftool } from 'exiftool-vendored'
import { getDb, getPhotosDir } from '../db'
import {
  batchQrImportBatchesTable,
  batchQrImportEventsTable,
  batchQrImportItemsTable,
  capturesTable,
  classesTable,
  imageFilesTable,
  projectsTable,
  studentsTable,
} from '../db/schema'
import type {
  BatchQrImportBatch,
  BatchQrImportBatchSummary,
  BatchQrImportCommitResult,
  BatchQrImportItem,
  BatchQrImportProgressEvent,
  BatchQrImportSequence,
} from '../../shared/types'
import { getCaptureFileRole, normalizeBaseFilename } from '../lib/capturePairing'
import { createLocalPreviewUrl } from '../lib/localPreviewProtocol'
import {
  isConfirmedQrSlateForArchive,
  planBatchQrImport,
  type BatchQrImportCandidate,
} from '../lib/batchQrImportPlanner'
import { generateThumbnail, inspectQrImage } from '../lib/qrReader'
import {
  ensureProjectStorageLayout,
  getPhotoSystemLayout,
  getProjectStorageLayout,
} from '../lib/storageLayout'
import {
  createWatchedPhotoStore,
  processWatchedPhoto,
} from '../lib/watchedPhotoProcessor'
import {
  hasProcessedCaptureSource,
  hasProcessedQrMarkerSource,
  recordRawCapture,
} from '../lib/captureRepository'
import { notifyLiveUploadJobQueued } from './upload'

type DesktopDb = ReturnType<typeof getDb>
type BatchRow = typeof batchQrImportBatchesTable.$inferSelect
type BatchItemRow = typeof batchQrImportItemsTable.$inferSelect

const MAX_IMPORT_FILES = 25_000
const MIN_FREE_SPACE_BUFFER = 64 * 1024 * 1024

interface FoundFile {
  sourcePath: string
  fileName: string
  size: number
  mtimeMs: number
}

interface StagedCandidate {
  rowId: number
  stagedPath: string
  candidate: BatchQrImportCandidate
  qrPayload: string | null
  qrProjectName: string | null
  qrClassName: string | null
  failureReason: string | null
}

function now(): string {
  return new Date().toISOString()
}

function assertProjectId(projectId: unknown): asserts projectId is number {
  if (!Number.isSafeInteger(projectId) || Number(projectId) <= 0) {
    throw new Error('Choose a valid project before importing.')
  }
}

function assertBatchId(batchId: unknown): asserts batchId is string {
  if (typeof batchId !== 'string' || batchId.length < 8 || batchId.length > 80) {
    throw new Error('The selected import batch is not valid.')
  }
}

function safeFileName(fileName: string): string {
  return basename(fileName)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .slice(0, 180) || 'photo'
}

function isWithin(parent: string, candidate: string): boolean {
  const rel = relative(resolve(parent), resolve(candidate))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function stageRoot(): string {
  return join(app.getPath('userData'), 'batch-qr-import')
}

function stageDirectory(batchId: string): string {
  return join(stageRoot(), 'staging', batchId)
}

function archiveDirectory(projectId: number, batchId: string): string {
  return join(stageRoot(), 'qr-archive', String(projectId), batchId)
}

function sendProgress(
  sender: Electron.WebContents,
  event: BatchQrImportProgressEvent,
): void {
  if (!sender.isDestroyed()) sender.send('batchQrImport:progress', event)
}

async function findCaptureFiles(root: string): Promise<FoundFile[]> {
  const found: FoundFile[] = []
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      const absolutePath = join(directory, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await visit(absolutePath)
        continue
      }
      if (!entry.isFile() || !getCaptureFileRole(entry.name)) continue
      const info = await stat(absolutePath)
      if (!info.isFile()) continue
      found.push({
        sourcePath: absolutePath,
        fileName: entry.name,
        size: info.size,
        mtimeMs: info.mtimeMs,
      })
      if (found.length > MAX_IMPORT_FILES) {
        throw new Error(`This folder contains more than ${MAX_IMPORT_FILES.toLocaleString()} supported image files. Import one camera card at a time.`)
      }
    }
  }
  try {
    await visit(root)
  } catch {
    throw new Error('The selected folder or one of its subfolders could not be read.')
  }
  return found.sort((a, b) =>
    relative(root, a.sourcePath).localeCompare(relative(root, b.sourcePath), undefined, {
      numeric: true,
      sensitivity: 'base',
    }),
  )
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk: Buffer) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolveHash(hash.digest('hex')))
  })
}

function relativeCameraFolder(root: string, sourcePath: string): string {
  const folders = relative(root, dirname(sourcePath)).split(sep).filter(Boolean)
  const dcimIndex = folders.findIndex((folder) => folder.toLocaleLowerCase() === 'dcim')
  const cameraRoot = dcimIndex >= 0
    ? folders.slice(0, dcimIndex).join('/') || folders[dcimIndex + 1] || basename(root)
    : folders[0] || basename(root)
  return cameraRoot || basename(root) || 'camera card'
}

async function checkStagingSpace(requiredBytes: number): Promise<void> {
  let availableBytes: number
  try {
    const disk = await statfs(app.getPath('userData'))
    availableBytes = Number(disk.bavail) * Number(disk.bsize)
  } catch {
    throw new Error('Could not verify free disk space. The camera-card import was stopped safely.')
  }
  if (!Number.isFinite(availableBytes) || availableBytes < requiredBytes + MIN_FREE_SPACE_BUFFER) {
    const requiredMb = Math.ceil((requiredBytes + MIN_FREE_SPACE_BUFFER) / 1024 / 1024)
    const availableMb = Math.max(0, Math.floor(availableBytes / 1024 / 1024))
    throw new Error(`This import needs about ${requiredMb} MB of free space, but only ${availableMb} MB is available.`)
  }
}

function getProjectOrThrow(db: DesktopDb, projectId: number) {
  const project = db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get()
  if (!project) throw new Error('Project not found.')
  return project
}

function projectForImport(db: DesktopDb, projectId: number) {
  const project = getProjectOrThrow(db, projectId)
  if (project.finishedAt || project.archivedAt || project.localFilesDeletedAt) {
    throw new Error('This project is finished, archived, or has had its local files deleted. Import is blocked.')
  }
  return project
}

function getBatchOrThrow(db: DesktopDb, projectId: number, batchId: string): BatchRow {
  const batch = db.select().from(batchQrImportBatchesTable).where(and(
    eq(batchQrImportBatchesTable.id, batchId),
    eq(batchQrImportBatchesTable.projectId, projectId),
  )).get()
  if (!batch) throw new Error('The selected batch does not belong to this project.')
  return batch
}

function getReviewableBatch(db: DesktopDb, projectId: number, batchId: string): BatchRow {
  const batch = getBatchOrThrow(db, projectId, batchId)
  if (batch.status === 'importing') throw new Error('This batch is already importing.')
  return batch
}

function recordEvent(
  db: DesktopDb,
  input: {
    batchId: string
    itemId?: number | null
    eventType: string
    sourceFileName?: string | null
    previousStudentId?: number | null
    newStudentId?: number | null
    details?: string | null
  },
): void {
  db.insert(batchQrImportEventsTable).values({
    batchId: input.batchId,
    itemId: input.itemId ?? null,
    eventType: input.eventType,
    sourceFileName: input.sourceFileName ?? null,
    previousStudentId: input.previousStudentId ?? null,
    newStudentId: input.newStudentId ?? null,
    details: input.details ?? null,
    createdAt: now(),
  }).run()
}

function studentLookup(db: DesktopDb, projectId: number) {
  const rows = db.select({
    id: studentsTable.id,
    generatedStudentId: studentsTable.generatedStudentId,
    firstName: studentsTable.firstName,
    lastName: studentsTable.lastName,
    className: classesTable.className,
  }).from(studentsTable)
    .innerJoin(classesTable, eq(studentsTable.classId, classesTable.id))
    .where(eq(studentsTable.projectId, projectId))
    .all()
  const byId = new Map(rows.map((student) => [student.id, student]))
  return { rows, byId }
}

function countBatchItems(rows: BatchItemRow[]) {
  return {
    readyCount: rows.filter((row) =>
      row.fileRole === 'JPEG' && row.status === 'ready' && row.portraitConfirmed,
    ).length,
    needsReviewCount: rows.filter((row) =>
      row.status === 'needs_review'
      || row.status === 'failed'
      || (row.status === 'ready' && !row.portraitConfirmed),
    ).length,
    groupPhotoCount: rows.filter((row) => row.fileRole === 'JPEG' && row.status === 'group_photo').length,
    duplicateCount: rows.filter((row) => row.status === 'duplicate').length,
    importedCount: rows.filter((row) => row.status === 'imported').length,
  }
}

function toItemDto(
  row: BatchItemRow,
  studentsById: Map<number, ReturnType<typeof studentLookup>['rows'][number]>,
): BatchQrImportItem {
  const assigned = row.studentId === null ? undefined : studentsById.get(row.studentId)
  const suggestedId = row.detectedStudentId ?? null
  const suggested = suggestedId === null ? undefined : studentsById.get(suggestedId)
  const previewUrl = row.thumbnailPath && existsFile(row.thumbnailPath)
    ? createLocalPreviewUrl(row.thumbnailPath, `batch-qr-${row.batchId}-${row.id}`)
    : null
  return {
    id: row.id,
    sequenceId: row.sequenceId,
    fileName: row.fileName,
    fileRole: row.fileRole,
    capturedAt: row.capturedAt,
    timeSource: row.timeSource,
    cameraLabel: row.cameraLabel,
    status: row.status,
    qrStatus: row.qrStatus,
    reason: row.reason,
    portraitConfirmed: row.portraitConfirmed,
    studentId: row.studentId,
    studentName: assigned ? `${assigned.firstName} ${assigned.lastName}` : null,
    suggestedStudentId: assigned ? null : suggestedId,
    suggestedStudentName: !assigned && suggested ? `${suggested.firstName} ${suggested.lastName}` : null,
    previewUrl,
    isQrSlate: row.isQrSlate,
    manualOverride: row.manualOverride,
    sourceAvailable: existsFile(row.stagedPath)
      || (row.archivePath !== null && existsFile(row.archivePath))
      || row.status === 'imported'
      || row.status === 'skipped'
      || row.status === 'duplicate',
  }
}

function existsFile(filePath: string): boolean {
  return existsSync(filePath)
}

function loadBatch(
  db: DesktopDb,
  projectId: number,
  batchId: string,
): BatchQrImportBatch {
  const batch = getBatchOrThrow(db, projectId, batchId)
  const itemRows = db.select().from(batchQrImportItemsTable)
    .where(eq(batchQrImportItemsTable.batchId, batchId))
    .all()
    .sort((a, b) => a.fileOrder - b.fileOrder)
  const { byId: studentsById } = studentLookup(db, projectId)
  const items = itemRows.map((row) => toItemDto(row, studentsById))
  const grouped = new Map<string, BatchQrImportItem[]>()
  for (const item of items) {
    if (!item.sequenceId) continue
    const sequenceItems = grouped.get(item.sequenceId) ?? []
    sequenceItems.push(item)
    grouped.set(item.sequenceId, sequenceItems)
  }
  const sequences: BatchQrImportSequence[] = [...grouped.entries()].map(([id, sequenceItems]) => {
    const assigned = sequenceItems.find((item) => item.studentId !== null)
    const suggested = sequenceItems.find((item) => item.suggestedStudentId !== null)
    const cameraLabel = sequenceItems.find((item) => item.cameraLabel)?.cameraLabel ?? null
    return {
      id,
      cameraLabel,
      studentId: assigned?.studentId ?? null,
      studentName: assigned?.studentName ?? null,
      suggestedStudentId: !assigned ? suggested?.suggestedStudentId ?? null : null,
      suggestedStudentName: !assigned ? suggested?.suggestedStudentName ?? null : null,
      items: sequenceItems,
    }
  })
  const counts = countBatchItems(itemRows)
  return {
    id: batch.id,
    projectId: batch.projectId,
    sourceLabel: batch.sourceLabel,
    status: batch.status,
    totalFiles: batch.totalFiles,
    processedFiles: batch.processedFiles,
    ...counts,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
    sequences,
    items,
  }
}

function listBatches(db: DesktopDb, projectId: number): BatchQrImportBatchSummary[] {
  const batches = db.select().from(batchQrImportBatchesTable)
    .where(eq(batchQrImportBatchesTable.projectId, projectId))
    .all()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return batches.map((batch) => {
    const rows = db.select().from(batchQrImportItemsTable)
      .where(eq(batchQrImportItemsTable.batchId, batch.id))
      .all()
    const counts = countBatchItems(rows)
    return {
      id: batch.id,
      projectId: batch.projectId,
      sourceLabel: batch.sourceLabel,
      status: batch.status,
      totalFiles: batch.totalFiles,
      processedFiles: batch.processedFiles,
      needsReviewCount: counts.needsReviewCount,
      groupPhotoCount: counts.groupPhotoCount,
      importedCount: counts.importedCount,
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
    }
  })
}

function cameraLabelFromMetadata(
  root: string,
  sourcePath: string,
  metadata: Record<string, unknown> | null,
): string {
  const model = String(metadata?.Model ?? '').trim()
  const serial = String(metadata?.SerialNumber ?? metadata?.SerialNumber1 ?? '').trim()
  const cardFolder = relativeCameraFolder(root, sourcePath)
  if (serial) return `${model || 'Camera'} · ${serial}`
  return `${model || 'Camera card'} · ${cardFolder}`
}

function validateStudentInProject(db: DesktopDb, projectId: number, studentId: number) {
  if (!Number.isSafeInteger(studentId) || studentId <= 0) {
    throw new Error('Choose a valid student.')
  }
  const student = db.select().from(studentsTable).where(and(
    eq(studentsTable.id, studentId),
    eq(studentsTable.projectId, projectId),
  )).get()
  if (!student) throw new Error('The selected student is not in this project.')
  return student
}

function pairRows(
  rows: BatchItemRow[],
  item: BatchItemRow,
): BatchItemRow[] {
  const base = normalizeBaseFilename(item.fileName)
  const capturedAt = item.capturedAt ? Date.parse(item.capturedAt) : 0
  return rows.filter((candidate) => {
    if (candidate.id === item.id
      || candidate.fileRole === item.fileRole
      || candidate.cameraLabel !== item.cameraLabel) return false
    if (normalizeBaseFilename(candidate.fileName) !== base) return false
    if (!candidate.capturedAt || !item.capturedAt) return true
    const candidateTime = Date.parse(candidate.capturedAt)
    return !Number.isFinite(candidateTime) || !Number.isFinite(capturedAt)
      || Math.abs(candidateTime - capturedAt) <= 120_000
  })
}

function updateBatchTimestamp(db: DesktopDb, batchId: string, status?: BatchRow['status']): void {
  db.update(batchQrImportBatchesTable)
    .set({ updatedAt: now(), ...(status ? { status } : {}) })
    .where(eq(batchQrImportBatchesTable.id, batchId))
    .run()
}

async function scanCameraCard(
  sender: Electron.WebContents,
  projectId: number,
): Promise<{ batchId: string } | null> {
  const db = getDb()
  const project = projectForImport(db, projectId)
  const owner = BrowserWindow.fromWebContents(sender)
  const selection = await dialog.showOpenDialog(owner ?? undefined, {
    title: 'Choose a camera card folder',
    properties: ['openDirectory'],
  })
  if (selection.canceled || !selection.filePaths[0]) return null
  const sourceRoot = resolve(selection.filePaths[0])
  const sourceLabel = basename(sourceRoot) || 'Camera card'
  const files = await findCaptureFiles(sourceRoot)
  if (files.length === 0) throw new Error('No supported JPEG or RAW images were found in that folder.')
  await checkStagingSpace(files.reduce((sum, file) => sum + file.size, 0))

  const batchId = randomUUID()
  const stagingDir = stageDirectory(batchId)
  await mkdir(stagingDir, { recursive: true })
  const createdAt = now()
  db.insert(batchQrImportBatchesTable).values({
    id: batchId,
    projectId,
    sourceLabel,
    status: 'scanning',
    totalFiles: files.length,
    processedFiles: 0,
    createdAt,
    updatedAt: createdAt,
  }).run()

  const existingProjectItems = db.select().from(batchQrImportItemsTable)
    .where(eq(batchQrImportItemsTable.projectId, projectId))
    .all()
  const priorContent = new Set(
    existingProjectItems
      .filter((item) => item.importedPhotoId !== null
        || item.importedCaptureId !== null
        || item.archivePath !== null)
      .map((item) => `${item.fileRole}:${item.contentHash}`),
  )
  const currentContent = new Set<string>()
  const staged: StagedCandidate[] = []

  try {
    for (let index = 0; index < files.length; index++) {
      const source = files[index]
      const fileRole = getCaptureFileRole(source.fileName)!
      const stagedPath = join(
        stagingDir,
        `${String(index + 1).padStart(6, '0')}-${safeFileName(source.fileName)}`,
      )
      let capturedAt = new Date(source.mtimeMs).toISOString()
      let capturedAtMs: number | null = null
      let timeSource: 'exif' | 'missing' = 'missing'
      let contentHash = `unavailable:${randomUUID()}`
      let thumbnailPath: string | null = null
      let cameraLabel = relativeCameraFolder(sourceRoot, source.sourcePath)
      let qrResult = null as Awaited<ReturnType<typeof inspectQrImage>>['result']
      let possibleQrSlate = false
      let qrPayload: string | null = null
      let qrProjectName: string | null = null
      let qrClassName: string | null = null
      let failureReason: string | null = null

      try {
        await copyFile(source.sourcePath, stagedPath, fsConstants.COPYFILE_EXCL)
        if (fileRole === 'JPEG') {
          const thumbnail = await generateThumbnail(stagedPath, 180)
          if (thumbnail) {
            thumbnailPath = join(stagingDir, 'thumbnails', `${index + 1}.jpg`)
            await mkdir(dirname(thumbnailPath), { recursive: true })
            await writeFile(thumbnailPath, Buffer.from(thumbnail.split(',').at(-1)!, 'base64'))
          }
          const inspection = await inspectQrImage(stagedPath)
          qrResult = inspection.result
          possibleQrSlate = inspection.possibleQrSlate
          qrPayload = qrResult?.raw ?? null
          qrProjectName = qrResult?.projectName ?? null
          qrClassName = qrResult?.className ?? null
        }
        contentHash = await sha256File(stagedPath)
        try {
          const metadata = await exiftool.read(stagedPath)
          const originalTime = metadata.DateTimeOriginal?.toMillis()
          if (typeof originalTime === 'number' && Number.isFinite(originalTime)) {
            capturedAtMs = originalTime
            capturedAt = new Date(originalTime).toISOString()
            timeSource = 'exif'
          }
          cameraLabel = cameraLabelFromMetadata(
            sourceRoot,
            source.sourcePath,
            metadata as unknown as Record<string, unknown>,
          )
        } catch {
          // Missing or malformed EXIF is retained as a review condition.
        }
      } catch {
        failureReason = 'This file could not be copied or read. Reconnect the card and rescan it.'
      }

      const duplicate = priorContent.has(`${fileRole}:${contentHash}`)
        || currentContent.has(`${fileRole}:${contentHash}`)
        || hasProcessedCaptureSource(db, source.sourcePath)
        || hasProcessedQrMarkerSource(db, source.sourcePath)
      if (contentHash && !contentHash.startsWith('unavailable:')) {
        currentContent.add(`${fileRole}:${contentHash}`)
      }

      const inserted = db.insert(batchQrImportItemsTable).values({
        batchId,
        projectId,
        sequenceId: null,
        fileOrder: index,
        sourcePath: source.sourcePath,
        stagedPath,
        thumbnailPath,
        archivePath: null,
        fileName: source.fileName,
        fileRole,
        capturedAt,
        timeSource,
        cameraLabel,
        contentHash,
        qrStatus: 'none',
        qrPayload,
        qrProjectName,
        qrClassName,
        detectedStudentId: null,
        studentId: null,
        status: failureReason ? 'failed' : 'needs_review',
        reason: failureReason ?? 'Scan is still being prepared.',
        isQrSlate: false,
        manualOverride: false,
        createdAt,
        updatedAt: now(),
      }).returning({ id: batchQrImportItemsTable.id }).get()

      const candidate: BatchQrImportCandidate = {
        fileOrder: index,
        fileName: source.fileName,
        filePath: source.sourcePath,
        fileRole,
        capturedAtMs,
        timeSource,
        cameraLabel,
        contentHash,
        duplicate,
        qrResult,
        possibleQrSlate,
      }
      staged.push({
        rowId: inserted.id,
        stagedPath,
        candidate,
        qrPayload,
        qrProjectName,
        qrClassName,
        failureReason,
      })
      db.update(batchQrImportBatchesTable)
        .set({ processedFiles: index + 1, updatedAt: now() })
        .where(eq(batchQrImportBatchesTable.id, batchId))
        .run()
      sendProgress(sender, {
        batchId,
        phase: 'staging',
        processedFiles: index + 1,
        totalFiles: files.length,
        currentFileName: source.fileName,
      })
    }

    const students = studentLookup(db, projectId).rows
    const plans = planBatchQrImport(
      { schoolName: project.schoolName },
      students.map((student) => ({
        id: student.id,
        generatedStudentId: student.generatedStudentId,
        firstName: student.firstName,
        lastName: student.lastName,
        className: student.className,
      })),
      staged.map((item) => item.candidate),
    )
    const bySource = new Map(staged.map((item) => [item.candidate.filePath, item]))
    for (let fileOrder = 0; fileOrder < plans.length; fileOrder++) {
      const plan = plans[fileOrder]
      const stagedItem = bySource.get(plan.candidate.filePath)
      if (!stagedItem) continue
      const status = stagedItem.failureReason ? 'failed' : plan.status
      const reason = stagedItem.failureReason ?? plan.reason
      db.update(batchQrImportItemsTable).set({
        fileOrder,
        sequenceId: plan.sequenceId,
        status,
        portraitConfirmed: false,
        qrStatus: plan.qrStatus,
        studentId: plan.studentId,
        detectedStudentId: plan.detectedStudentId,
        isQrSlate: plan.isQrSlate,
        reason,
        qrPayload: stagedItem.qrPayload,
        qrProjectName: stagedItem.qrProjectName,
        qrClassName: stagedItem.qrClassName,
        updatedAt: now(),
      }).where(eq(batchQrImportItemsTable.id, stagedItem.rowId)).run()
      if (plan.status === 'duplicate') {
        await rm(stagedItem.stagedPath, { force: true }).catch(() => {})
      }
      if (plan.isQrSlate || plan.status === 'needs_review') {
        recordEvent(db, {
          batchId,
          itemId: stagedItem.rowId,
          eventType: plan.isQrSlate ? 'qr_slate_detected' : 'held_for_review',
          sourceFileName: plan.candidate.fileName,
          newStudentId: plan.detectedStudentId,
          details: reason,
        })
      } else if (plan.status === 'ready' && plan.studentId !== null) {
        recordEvent(db, {
          batchId,
          itemId: stagedItem.rowId,
          eventType: 'automatic_assignment',
          sourceFileName: plan.candidate.fileName,
          newStudentId: plan.studentId,
        })
      }
    }

    updateBatchTimestamp(db, batchId, 'review')
    sendProgress(sender, {
      batchId,
      phase: 'scanning',
      processedFiles: files.length,
      totalFiles: files.length,
      currentFileName: 'Review batch ready',
    })
    return { batchId }
  } catch (error) {
    updateBatchTimestamp(db, batchId, 'interrupted')
    throw error
  }
}

function getItemOrThrow(db: DesktopDb, batchId: string, itemId: number): BatchItemRow {
  if (!Number.isSafeInteger(itemId) || itemId <= 0) throw new Error('Choose a valid photo.')
  const item = db.select().from(batchQrImportItemsTable).where(and(
    eq(batchQrImportItemsTable.id, itemId),
    eq(batchQrImportItemsTable.batchId, batchId),
  )).get()
  if (!item) throw new Error('The selected photo is not in this batch.')
  return item
}

function assertItemEditable(item: BatchItemRow): void {
  if (item.status === 'imported' || item.status === 'skipped' || item.status === 'duplicate') {
    throw new Error('This item has already been imported, skipped, or identified as a duplicate.')
  }
}

function updateAssignedItems(
  db: DesktopDb,
  batchId: string,
  items: BatchItemRow[],
  studentId: number,
  reason: string,
  sequenceId?: string,
): void {
  const timestamp = now()
  db.transaction((tx) => {
    for (const item of items) {
      if (item.status === 'imported' || item.status === 'skipped' || item.status === 'duplicate') continue
      if (item.status === 'group_photo') {
        if (sequenceId) {
          tx.update(batchQrImportItemsTable).set({
            sequenceId,
            updatedAt: timestamp,
          }).where(eq(batchQrImportItemsTable.id, item.id)).run()
        }
        continue
      }
      if (item.isQrSlate) {
        tx.update(batchQrImportItemsTable).set({
          ...(sequenceId ? { sequenceId } : {}),
          studentId: null,
          detectedStudentId: studentId,
          status: 'qr_slate',
          portraitConfirmed: false,
          manualOverride: true,
          reason: 'QR slate confirmed; this frame will not enter the student photo folder.',
          updatedAt: timestamp,
        }).where(eq(batchQrImportItemsTable.id, item.id)).run()
      } else {
        const sourceExists = existsFile(item.stagedPath)
        tx.update(batchQrImportItemsTable).set({
          ...(sequenceId ? { sequenceId } : {}),
          studentId,
          status: sourceExists ? 'needs_review' : 'failed',
          portraitConfirmed: false,
          manualOverride: true,
          reason: sourceExists
            ? `${reason} Confirm this is an individual portrait or mark it as a group photo.`
            : 'The staged source file is unavailable; rescan the camera card.',
          updatedAt: timestamp,
        }).where(eq(batchQrImportItemsTable.id, item.id)).run()
      }
      tx.insert(batchQrImportEventsTable).values({
        batchId,
        itemId: item.id,
        eventType: item.isQrSlate ? 'qr_slate_confirmed' : 'manual_assignment',
        sourceFileName: item.fileName,
        previousStudentId: item.studentId,
        newStudentId: studentId,
        details: reason,
        createdAt: timestamp,
      }).run()
    }
  })
}

function assignSequence(
  db: DesktopDb,
  projectId: number,
  batchId: string,
  sequenceId: string,
  studentId: number,
): BatchQrImportBatch {
  projectForImport(db, projectId)
  getReviewableBatch(db, projectId, batchId)
  validateStudentInProject(db, projectId, studentId)
  if (typeof sequenceId !== 'string' || !sequenceId || sequenceId.length > 200) {
    throw new Error('Choose a valid sequence.')
  }
  const rows = db.select().from(batchQrImportItemsTable).where(and(
    eq(batchQrImportItemsTable.batchId, batchId),
    eq(batchQrImportItemsTable.sequenceId, sequenceId),
  )).all()
  if (!rows.length) throw new Error('That sequence is no longer available.')
  const editable = rows.filter((row) =>
    row.status !== 'imported'
    && row.status !== 'skipped'
    && row.status !== 'duplicate'
    && row.status !== 'group_photo',
  )
  if (!editable.length) throw new Error('That sequence has no photos left to assign.')
  updateAssignedItems(db, batchId, editable, studentId, 'Manually assigned by the photographer.')
  updateBatchTimestamp(db, batchId)
  recordEvent(db, {
    batchId,
    eventType: 'manual_sequence_assignment',
    newStudentId: studentId,
    details: `sequence=${sequenceId}`,
  })
  return loadBatch(db, projectId, batchId)
}

function assignItem(
  db: DesktopDb,
  projectId: number,
  batchId: string,
  itemId: number,
  studentId: number,
): BatchQrImportBatch {
  projectForImport(db, projectId)
  getReviewableBatch(db, projectId, batchId)
  validateStudentInProject(db, projectId, studentId)
  const item = getItemOrThrow(db, batchId, itemId)
  assertItemEditable(item)
  if (item.status === 'group_photo') {
    throw new Error('Unmark this group photo before assigning it to a student.')
  }
  if (item.isQrSlate && item.sequenceId) {
    return assignSequence(db, projectId, batchId, item.sequenceId, studentId)
  }
  const rows = db.select().from(batchQrImportItemsTable)
    .where(eq(batchQrImportItemsTable.batchId, batchId))
    .all()
  const paired = pairRows(rows, item).filter((row) =>
    row.status !== 'imported'
    && row.status !== 'skipped'
    && row.status !== 'duplicate'
    && row.status !== 'group_photo',
  )
  const sequenceId = item.sequenceId ?? `${batchId}:manual:${item.id}`
  updateAssignedItems(
    db,
    batchId,
    [item, ...paired],
    studentId,
    'Manually assigned by the photographer.',
    sequenceId,
  )
  updateBatchTimestamp(db, batchId)
  return loadBatch(db, projectId, batchId)
}

function confirmPortrait(
  db: DesktopDb,
  projectId: number,
  batchId: string,
  itemId: number,
): BatchQrImportBatch {
  projectForImport(db, projectId)
  getReviewableBatch(db, projectId, batchId)
  const item = getItemOrThrow(db, batchId, itemId)
  assertItemEditable(item)
  if (item.fileRole !== 'JPEG' || item.isQrSlate) {
    throw new Error('Confirm the JPEG portrait, not a RAW file or QR slate.')
  }
  if (item.status === 'group_photo') {
    throw new Error('Unmark this group photo before confirming an individual portrait.')
  }
  if (item.status !== 'needs_review' || item.portraitConfirmed) {
    throw new Error('This image is not waiting for portrait confirmation.')
  }
  if (item.studentId === null) {
    throw new Error('Assign this image to a student before confirming it as a portrait.')
  }
  validateStudentInProject(db, projectId, item.studentId)
  if (!existsFile(item.stagedPath)) {
    throw new Error('The staged source file is unavailable; rescan the camera card.')
  }

  const rows = db.select().from(batchQrImportItemsTable)
    .where(eq(batchQrImportItemsTable.batchId, batchId))
    .all()
  const paired = [item, ...pairRows(rows, item)].filter((row) =>
    row.status !== 'imported'
    && row.status !== 'skipped'
    && row.status !== 'duplicate'
    && row.status !== 'group_photo',
  )
  const timestamp = now()
  db.transaction((tx) => {
    for (const row of paired) {
      const sourceExists = existsFile(row.stagedPath)
      tx.update(batchQrImportItemsTable).set({
        status: sourceExists ? 'ready' : 'failed',
        portraitConfirmed: sourceExists,
        reason: sourceExists
          ? 'Photographer confirmed this is an individual student portrait.'
          : 'The staged source file is unavailable; rescan the camera card.',
        manualOverride: true,
        updatedAt: timestamp,
      }).where(eq(batchQrImportItemsTable.id, row.id)).run()
      tx.insert(batchQrImportEventsTable).values({
        batchId,
        itemId: row.id,
        eventType: sourceExists ? 'individual_portrait_confirmed' : 'portrait_confirmation_source_missing',
        sourceFileName: row.fileName,
        newStudentId: item.studentId,
        details: sourceExists ? undefined : 'The photographer confirmed the JPEG, but this paired source file is unavailable.',
        createdAt: timestamp,
      }).run()
    }
  })
  updateBatchTimestamp(db, batchId)
  return loadBatch(db, projectId, batchId)
}

function setGroupPhoto(
  db: DesktopDb,
  projectId: number,
  batchId: string,
  itemId: number,
  isGroupPhoto: boolean,
): BatchQrImportBatch {
  projectForImport(db, projectId)
  getReviewableBatch(db, projectId, batchId)
  const item = getItemOrThrow(db, batchId, itemId)
  assertItemEditable(item)
  if (item.fileRole !== 'JPEG' || item.isQrSlate) {
    throw new Error('Mark the JPEG image as a group photo, not a RAW file or QR slate.')
  }
  if (!isGroupPhoto && item.status !== 'group_photo') {
    throw new Error('This image is not marked as a group photo.')
  }

  const rows = db.select().from(batchQrImportItemsTable)
    .where(eq(batchQrImportItemsTable.batchId, batchId))
    .all()
  const paired = [item, ...pairRows(rows, item)].filter((row) =>
    row.status !== 'imported'
    && row.status !== 'skipped'
    && row.status !== 'duplicate',
  )
  const timestamp = now()
  db.transaction((tx) => {
    for (const row of paired) {
      tx.update(batchQrImportItemsTable).set({
        status: isGroupPhoto ? 'group_photo' : 'needs_review',
        studentId: null,
        portraitConfirmed: false,
        manualOverride: true,
        reason: isGroupPhoto
          ? 'Marked as a group photo; held out of student portraits.'
          : 'Group mark removed. Assign a student and confirm only if this is an individual portrait.',
        updatedAt: timestamp,
      }).where(eq(batchQrImportItemsTable.id, row.id)).run()
      tx.insert(batchQrImportEventsTable).values({
        batchId,
        itemId: row.id,
        eventType: isGroupPhoto ? 'group_photo_marked' : 'group_photo_unmarked',
        sourceFileName: row.fileName,
        previousStudentId: row.studentId,
        details: 'Group photos are not copied into individual student folders.',
        createdAt: timestamp,
      }).run()
    }
  })
  updateBatchTimestamp(db, batchId)
  return loadBatch(db, projectId, batchId)
}

function splitBefore(
  db: DesktopDb,
  projectId: number,
  batchId: string,
  itemId: number,
  studentId: number,
): BatchQrImportBatch {
  projectForImport(db, projectId)
  getReviewableBatch(db, projectId, batchId)
  validateStudentInProject(db, projectId, studentId)
  const item = getItemOrThrow(db, batchId, itemId)
  assertItemEditable(item)
  if (item.isQrSlate || !item.sequenceId) {
    throw new Error('Choose a photo inside a sequence to split before it.')
  }
  const suffix = db.select().from(batchQrImportItemsTable)
    .where(and(
      eq(batchQrImportItemsTable.batchId, batchId),
      eq(batchQrImportItemsTable.sequenceId, item.sequenceId),
    ))
    .all()
    .filter((row) => row.fileOrder >= item.fileOrder)
    .sort((a, b) => a.fileOrder - b.fileOrder)
  if (!suffix.some((row) => row.id === item.id)) throw new Error('The sequence changed; reload and try again.')
  const newSequenceId = `${item.sequenceId}:split:${randomUUID().slice(0, 8)}`
  updateAssignedItems(
    db,
    batchId,
    suffix,
    studentId,
    'Manually assigned after splitting this sequence.',
    newSequenceId,
  )
  updateBatchTimestamp(db, batchId)
  recordEvent(db, {
    batchId,
    itemId,
    eventType: 'sequence_split',
    sourceFileName: item.fileName,
    previousStudentId: item.studentId,
    newStudentId: studentId,
    details: `newSequence=${newSequenceId}`,
  })
  return loadBatch(db, projectId, batchId)
}

function mergeSequences(
  db: DesktopDb,
  projectId: number,
  batchId: string,
  sequenceIds: string[],
  studentId: number,
): BatchQrImportBatch {
  projectForImport(db, projectId)
  getReviewableBatch(db, projectId, batchId)
  validateStudentInProject(db, projectId, studentId)
  const uniqueIds = [...new Set(sequenceIds)]
  if (uniqueIds.length < 2 || uniqueIds.length > 50
    || uniqueIds.some((id) => typeof id !== 'string' || id.length > 200)) {
    throw new Error('Select between two and 50 sequences to merge.')
  }
  const rows = db.select().from(batchQrImportItemsTable)
    .where(eq(batchQrImportItemsTable.batchId, batchId))
    .all()
  const selected = rows.filter((row) => row.sequenceId && uniqueIds.includes(row.sequenceId))
  if (!uniqueIds.every((id) => selected.some((row) => row.sequenceId === id))) {
    throw new Error('One or more selected sequences are no longer available.')
  }
  if (selected.every((item) =>
    item.status === 'imported' || item.status === 'skipped' || item.status === 'duplicate',
  )) {
    throw new Error('The selected sequences have no photos left to merge.')
  }
  const mergedSequenceId = uniqueIds[0]
  updateAssignedItems(
    db,
    batchId,
    selected,
    studentId,
    'Manually merged and assigned by the photographer.',
    mergedSequenceId,
  )
  updateBatchTimestamp(db, batchId)
  recordEvent(db, {
    batchId,
    eventType: 'sequences_merged',
    newStudentId: studentId,
    details: JSON.stringify({ sequenceIds: uniqueIds, mergedSequenceId }),
  })
  return loadBatch(db, projectId, batchId)
}

function setQrSlate(
  db: DesktopDb,
  projectId: number,
  batchId: string,
  itemId: number,
  isQrSlate: boolean,
): BatchQrImportBatch {
  projectForImport(db, projectId)
  getReviewableBatch(db, projectId, batchId)
  const item = getItemOrThrow(db, batchId, itemId)
  assertItemEditable(item)
  if (item.status === 'group_photo') {
    throw new Error('Remove the group-photo mark before changing QR slate status.')
  }
  if (isQrSlate && item.fileRole === 'RAW') {
    throw new Error('A RAW file cannot be a QR slate; mark its JPEG companion instead.')
  }
  const allRows = db.select().from(batchQrImportItemsTable)
    .where(eq(batchQrImportItemsTable.batchId, batchId))
    .all()
  const pairedRows = pairRows(allRows, item)
  const sourceRows = [item, ...pairedRows].filter((row) =>
    row.status !== 'imported' && row.status !== 'skipped' && row.status !== 'duplicate',
  )
  const timestamp = now()
  const sequenceId = item.sequenceId ?? `${batchId}:manual:${item.id}`
  const verifiedStudentId = item.detectedStudentId
  db.transaction((tx) => {
    for (const row of sourceRows) {
      tx.update(batchQrImportItemsTable).set({
        sequenceId,
        isQrSlate,
        qrStatus: row.fileRole === 'RAW' ? item.qrStatus : row.qrStatus,
        detectedStudentId: row.fileRole === 'RAW' ? verifiedStudentId : row.detectedStudentId,
        studentId: null,
        status: isQrSlate ? 'qr_slate' : 'needs_review',
        portraitConfirmed: false,
        manualOverride: true,
        reason: isQrSlate
          ? 'Marked as a QR slate by the photographer.'
          : 'Marked as an ordinary photo; assign it before importing.',
        updatedAt: timestamp,
      }).where(eq(batchQrImportItemsTable.id, row.id)).run()
      tx.insert(batchQrImportEventsTable).values({
        batchId,
        itemId: row.id,
        eventType: isQrSlate ? 'manual_qr_slate' : 'manual_qr_slate_reversal',
        sourceFileName: row.fileName,
        previousStudentId: row.studentId,
        details: `isQrSlate=${isQrSlate}`,
        createdAt: timestamp,
      }).run()
    }

    if (item.sequenceId) {
      const later = allRows.filter((row) =>
        row.sequenceId === item.sequenceId
        && row.fileOrder > item.fileOrder
        && !row.isQrSlate
        && !row.manualOverride
        && row.status !== 'imported'
        && row.status !== 'skipped'
        && row.status !== 'duplicate',
      )
      for (const row of later) {
        const canTrustMarker = isQrSlate
          && item.qrStatus === 'verified'
          && verifiedStudentId !== null
        tx.update(batchQrImportItemsTable).set({
          studentId: canTrustMarker ? verifiedStudentId : null,
          status: 'needs_review',
          portraitConfirmed: false,
          reason: canTrustMarker
            ? 'Confirm this is an individual portrait or mark it as a group photo.'
            : 'This sequence follows an uncertain or removed QR slate; confirm the student.',
          updatedAt: timestamp,
        }).where(eq(batchQrImportItemsTable.id, row.id)).run()
      }
    }
  })
  updateBatchTimestamp(db, batchId)
  return loadBatch(db, projectId, batchId)
}

async function skipItem(
  db: DesktopDb,
  projectId: number,
  batchId: string,
  itemId: number,
): Promise<BatchQrImportBatch> {
  projectForImport(db, projectId)
  getReviewableBatch(db, projectId, batchId)
  const item = getItemOrThrow(db, batchId, itemId)
  assertItemEditable(item)
  const rows = db.select().from(batchQrImportItemsTable)
    .where(eq(batchQrImportItemsTable.batchId, batchId))
    .all()
  const paired = pairRows(rows, item)
  const skipped = [item, ...paired].filter((row) =>
    row.status !== 'imported' && row.status !== 'skipped' && row.status !== 'duplicate',
  )
  const timestamp = now()
  db.transaction((tx) => {
    for (const row of skipped) {
      tx.update(batchQrImportItemsTable).set({
        status: 'skipped',
        studentId: null,
        portraitConfirmed: false,
        reason: 'Skipped by the photographer.',
        updatedAt: timestamp,
      }).where(eq(batchQrImportItemsTable.id, row.id)).run()
      tx.insert(batchQrImportEventsTable).values({
        batchId,
        itemId: row.id,
        eventType: 'item_skipped',
        sourceFileName: row.fileName,
        previousStudentId: row.studentId,
        createdAt: timestamp,
      }).run()
    }
  })
  for (const row of skipped) {
    if (isWithin(stageDirectory(batchId), row.stagedPath)) {
      await rm(row.stagedPath, { force: true }).catch(() => {})
    }
  }
  updateBatchTimestamp(db, batchId)
  return loadBatch(db, projectId, batchId)
}

function nextAvailableRawName(directory: string, fileName: string): string {
  const cleanName = safeFileName(fileName)
  if (!existsFile(join(directory, cleanName))) return cleanName
  const extension = extname(cleanName)
  const stem = cleanName.slice(0, cleanName.length - extension.length)
  for (let suffix = 2; suffix < 100_000; suffix++) {
    const candidate = `${stem}-${suffix}${extension}`
    if (!existsFile(join(directory, candidate))) return candidate
  }
  throw new Error('Could not find a safe RAW filename in project storage.')
}

function findExistingCaptureForSource(db: DesktopDb, sourcePath: string) {
  const file = db.select().from(imageFilesTable)
    .where(eq(imageFilesTable.sourcePath, sourcePath))
    .get()
  if (!file) return null
  const capture = db.select().from(capturesTable)
    .where(eq(capturesTable.id, file.captureId))
    .get()
  if (!capture) return { captureId: file.captureId, photoId: null }
  return {
    captureId: capture.id,
    photoId: capture.legacyPhotoId,
  }
}

async function archiveQrSlate(
  db: DesktopDb,
  batch: BatchRow,
  item: BatchItemRow,
): Promise<void> {
  const archiveDir = archiveDirectory(batch.projectId, batch.id)
  await mkdir(archiveDir, { recursive: true })
  const destination = item.archivePath && isWithin(archiveDir, item.archivePath)
    ? item.archivePath
    : join(archiveDir, `${String(item.fileOrder + 1).padStart(6, '0')}-${safeFileName(item.fileName)}`)
  if (!isWithin(archiveDir, destination)) throw new Error('Unsafe QR archive destination.')

  const stagedExists = isWithin(stageDirectory(batch.id), item.stagedPath) && existsFile(item.stagedPath)
  if (existsFile(destination)) {
    const archivedHash = await sha256File(destination)
    if (archivedHash !== item.contentHash) throw new Error('An archived QR slate changed; review this file before continuing.')
  } else {
    if (!stagedExists) throw new Error('The staged QR slate is unavailable; reconnect the card and rescan it.')
    const stagedHash = await sha256File(item.stagedPath)
    if (stagedHash !== item.contentHash) throw new Error('The staged QR slate changed after scanning.')
    await copyFile(item.stagedPath, destination, fsConstants.COPYFILE_EXCL)
  }

  db.update(batchQrImportItemsTable).set({
    archivePath: destination,
    status: 'qr_slate',
    reason: 'QR slate archived separately; excluded from student photos.',
    updatedAt: now(),
  }).where(eq(batchQrImportItemsTable.id, item.id)).run()
  recordEvent(db, {
    batchId: batch.id,
    itemId: item.id,
    eventType: 'qr_slate_archived',
    sourceFileName: item.fileName,
    newStudentId: item.detectedStudentId,
    details: 'Archived outside project photo folders and omitted from uploads.',
  })
  if (stagedExists) await rm(item.stagedPath, { force: true })
}

async function commitReadyPhotos(
  sender: Electron.WebContents,
  projectId: number,
  batchId: string,
): Promise<BatchQrImportCommitResult> {
  const db = getDb()
  const project = projectForImport(db, projectId)
  const batch = getBatchOrThrow(db, projectId, batchId)
  if (batch.status === 'importing') throw new Error('This batch is already importing.')
  const items = db.select().from(batchQrImportItemsTable)
    .where(eq(batchQrImportItemsTable.batchId, batchId))
    .all()
    .sort((a, b) => a.fileOrder - b.fileOrder)
  const ready = items.filter((item) =>
    item.status === 'ready'
    && item.portraitConfirmed
    && !item.isQrSlate
    && item.studentId !== null,
  )
  const archives = items.filter(isConfirmedQrSlateForArchive)
  const groupPhotos = items.filter((item) => item.status === 'group_photo')
  if (!ready.length && !archives.length && !groupPhotos.length) {
    throw new Error('There are no confirmed portraits, QR slates, or group-photo holds to commit.')
  }

  const photoSystem = getPhotoSystemLayout(app.getPath('home'), dirname(getPhotosDir()))
  if (project.photoStoragePolicyVersion !== 2) {
    ensureProjectStorageLayout(getProjectStorageLayout(photoSystem, projectId, project.schoolName))
  }
  const result: BatchQrImportCommitResult = {
    imported: 0,
    duplicates: 0,
    skipped: 0,
    needsReview: 0,
    errors: 0,
  }
  updateBatchTimestamp(db, batchId, 'importing')
  const totalOperations = ready.length + archives.length
  let processedOperations = 0

  for (const item of archives) {
    try {
      await archiveQrSlate(db, batch, item)
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'QR slate could not be archived.'
      db.update(batchQrImportItemsTable).set({
        status: 'failed',
        reason,
        updatedAt: now(),
      }).where(eq(batchQrImportItemsTable.id, item.id)).run()
      recordEvent(db, {
        batchId,
        itemId: item.id,
        eventType: 'qr_slate_archive_failed',
        sourceFileName: item.fileName,
        details: reason,
      })
      result.errors++
    }
    processedOperations++
    sendProgress(sender, {
      batchId,
      phase: 'importing',
      processedFiles: processedOperations,
      totalFiles: totalOperations,
      currentFileName: item.fileName,
    })
  }

  for (const item of ready) {
    try {
      if (item.studentId === null) throw new Error('No student is assigned to this image.')
      const student = validateStudentInProject(db, projectId, item.studentId)
      if (!isWithin(stageDirectory(batchId), item.stagedPath) || !existsFile(item.stagedPath)) {
        throw new Error('The staged source file is unavailable; reconnect the card and rescan it.')
      }
      const actualHash = await sha256File(item.stagedPath)
      if (actualHash !== item.contentHash) {
        throw new Error('The staged source file changed after review; rescan the camera card.')
      }
      const capturedAt = item.capturedAt ?? (await stat(item.stagedPath)).mtime.toISOString()
      const previouslyImported = findExistingCaptureForSource(db, item.sourcePath)
      if (previouslyImported || hasProcessedCaptureSource(db, item.sourcePath)) {
        const photoId = previouslyImported?.photoId ?? null
        db.update(batchQrImportItemsTable).set({
          status: 'imported',
          importedPhotoId: photoId,
          importedCaptureId: previouslyImported?.captureId ?? null,
          updatedAt: now(),
          reason: 'This source was already imported; the existing photo record was reused.',
        }).where(eq(batchQrImportItemsTable.id, item.id)).run()
        result.duplicates++
        recordEvent(db, {
          batchId,
          itemId: item.id,
          eventType: 'duplicate_source_reused',
          sourceFileName: item.fileName,
          newStudentId: item.studentId,
        })
      } else if (item.fileRole === 'JPEG') {
        const store = createWatchedPhotoStore(db, item.sourcePath, { strictStudentOwnership: true })
        const outcome = await processWatchedPhoto(projectId, item.stagedPath, {
          store,
          photosDir: getPhotosDir(),
          originalFileName: item.fileName,
          readQr: async () => null,
          targetStudentId: student.id,
          capturedAt,
        })
        if (outcome.kind !== 'matched') throw new Error('The photo could not be assigned using the existing photo pipeline.')
        const capture = db.select().from(capturesTable)
          .where(eq(capturesTable.legacyPhotoId, outcome.photo.id))
          .get()
        db.update(batchQrImportItemsTable).set({
          status: 'imported',
          importedPhotoId: outcome.photo.id,
          importedCaptureId: capture?.id ?? null,
          reason: null,
          updatedAt: now(),
        }).where(eq(batchQrImportItemsTable.id, item.id)).run()
        result.imported++
        if (capture) {
          sender.send('capture:updated', {
            projectId,
            captureId: capture.id,
            studentId: student.id,
          })
        }
        recordEvent(db, {
          batchId,
          itemId: item.id,
          eventType: 'photo_imported',
          sourceFileName: item.fileName,
          newStudentId: student.id,
          details: `photoId=${outcome.photo.id}`,
        })
      } else {
        const className = db.select().from(classesTable)
          .where(eq(classesTable.id, student.classId)).get()?.className ?? 'Unassigned Class'
        const folder = getManagedPersonPhotoFolder(
          getPhotosDir(), project,
          className,
          student,
        )
        await mkdir(folder, { recursive: true })
        const name = formatUnifiedStudentPhotoName(
          student.firstName, student.lastName, student.generatedStudentId, item.fileName,
        )
        const rawPath = join(folder, nextAvailableRawName(folder, name))
        assertManagedPhotoDestination(getPhotosDir(), rawPath)
        await copyFile(item.stagedPath, rawPath, fsConstants.COPYFILE_EXCL)
        let rawResult: ReturnType<typeof recordRawCapture>
        try {
          rawResult = recordRawCapture(db, {
            projectId,
            studentId: student.id,
            classId: student.classId,
            pairingStudentId: student.id,
            filePath: item.sourcePath,
            storedPath: rawPath,
            fileName: item.fileName,
            capturedAt,
            strictStudentOwnership: true,
          })
        } catch (error) {
          await rm(rawPath, { force: true }).catch(() => {})
          throw error
        }
        if (rawResult.kind === 'duplicate') {
          await rm(rawPath, { force: true }).catch(() => {})
          result.duplicates++
        } else {
          result.imported++
        }
        sender.send('capture:updated', {
          projectId,
          captureId: rawResult.captureId,
          studentId: student.id,
        })
        db.update(batchQrImportItemsTable).set({
          status: rawResult.kind === 'duplicate' ? 'duplicate' : 'imported',
          importedCaptureId: rawResult.captureId,
          reason: null,
          updatedAt: now(),
        }).where(eq(batchQrImportItemsTable.id, item.id)).run()
        recordEvent(db, {
          batchId,
          itemId: item.id,
          eventType: rawResult.kind === 'duplicate' ? 'duplicate_raw_skipped' : 'raw_imported',
          sourceFileName: item.fileName,
          newStudentId: student.id,
          details: `captureId=${rawResult.captureId}`,
        })
      }
      await rm(item.stagedPath, { force: true }).catch(() => {})
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'This file could not be imported.'
      db.update(batchQrImportItemsTable).set({
        status: 'failed',
        reason,
        updatedAt: now(),
      }).where(eq(batchQrImportItemsTable.id, item.id)).run()
      recordEvent(db, {
        batchId,
        itemId: item.id,
        eventType: 'photo_import_failed',
        sourceFileName: item.fileName,
        newStudentId: item.studentId,
        details: reason,
      })
      result.errors++
    }
    processedOperations++
    sendProgress(sender, {
      batchId,
      phase: 'importing',
      processedFiles: processedOperations,
      totalFiles: totalOperations,
      currentFileName: item.fileName,
    })
  }

  const finalRows = db.select().from(batchQrImportItemsTable)
    .where(eq(batchQrImportItemsTable.batchId, batchId))
    .all()
  result.skipped = finalRows.filter((item) => item.status === 'skipped').length
  result.duplicates = finalRows.filter((item) => item.status === 'duplicate').length
  result.needsReview = finalRows.filter((item) =>
    item.status === 'needs_review'
    || item.status === 'failed'
    || (item.status === 'ready' && !item.portraitConfirmed),
  ).length
  const settled = finalRows.every((item) =>
    item.status === 'imported'
    || item.status === 'qr_slate'
    || item.status === 'group_photo'
    || item.status === 'skipped'
    || item.status === 'duplicate',
  )
  const hasImported = finalRows.some((item) => item.status === 'imported')
  const finalStatus: BatchRow['status'] = settled
    ? 'complete'
    : hasImported || result.errors > 0
      ? 'partial'
      : 'review'
  updateBatchTimestamp(db, batchId, finalStatus)
  if (result.imported > 0) notifyLiveUploadJobQueued(projectId)
  return result
}

export function registerBatchQrImportHandlers(): void {
  const db = getDb()
  const interrupted = db.select().from(batchQrImportBatchesTable)
    .all()
    .filter((batch) => batch.status === 'scanning' || batch.status === 'importing')
  for (const batch of interrupted) {
    db.update(batchQrImportBatchesTable).set({
      status: 'interrupted',
      updatedAt: now(),
    }).where(eq(batchQrImportBatchesTable.id, batch.id)).run()
    recordEvent(db, {
      batchId: batch.id,
      eventType: 'process_interrupted',
      details: 'The desktop closed while this batch was being scanned or imported. Existing source-path checks make retry safe.',
    })
  }

  ipcMain.handle('batchQrImport:list', (_event, args: { projectId: number }) => {
    assertProjectId(args?.projectId)
    getProjectOrThrow(getDb(), args.projectId)
    return listBatches(getDb(), args.projectId)
  })

  ipcMain.handle(
    'batchQrImport:get',
    (_event, args: { projectId: number; batchId: string }) => {
      assertProjectId(args?.projectId)
      assertBatchId(args?.batchId)
      getProjectOrThrow(getDb(), args.projectId)
      return loadBatch(getDb(), args.projectId, args.batchId)
    },
  )

  ipcMain.handle(
    'batchQrImport:scan',
    async (event, args: { projectId: number }) => {
      assertProjectId(args?.projectId)
      projectForImport(getDb(), args.projectId)
      return scanCameraCard(event.sender, args.projectId)
    },
  )

  ipcMain.handle(
    'batchQrImport:assignItem',
    (_event, args: { projectId: number; batchId: string; itemId: number; studentId: number }) => {
      assertProjectId(args?.projectId)
      assertBatchId(args?.batchId)
      return assignItem(getDb(), args.projectId, args.batchId, args.itemId, args.studentId)
    },
  )

  ipcMain.handle(
    'batchQrImport:confirmPortrait',
    (_event, args: { projectId: number; batchId: string; itemId: number }) => {
      assertProjectId(args?.projectId)
      assertBatchId(args?.batchId)
      return confirmPortrait(getDb(), args.projectId, args.batchId, args.itemId)
    },
  )

  ipcMain.handle(
    'batchQrImport:setGroupPhoto',
    (_event, args: { projectId: number; batchId: string; itemId: number; isGroupPhoto: boolean }) => {
      assertProjectId(args?.projectId)
      assertBatchId(args?.batchId)
      if (typeof args?.isGroupPhoto !== 'boolean') {
        throw new Error('Choose whether this is a group photo.')
      }
      return setGroupPhoto(getDb(), args.projectId, args.batchId, args.itemId, args.isGroupPhoto)
    },
  )

  ipcMain.handle(
    'batchQrImport:assignSequence',
    (_event, args: { projectId: number; batchId: string; sequenceId: string; studentId: number }) => {
      assertProjectId(args?.projectId)
      assertBatchId(args?.batchId)
      return assignSequence(getDb(), args.projectId, args.batchId, args.sequenceId, args.studentId)
    },
  )

  ipcMain.handle(
    'batchQrImport:setQrSlate',
    (_event, args: { projectId: number; batchId: string; itemId: number; isQrSlate: boolean }) => {
      assertProjectId(args?.projectId)
      assertBatchId(args?.batchId)
      if (typeof args?.isQrSlate !== 'boolean') throw new Error('Choose whether this frame is a QR slate.')
      return setQrSlate(getDb(), args.projectId, args.batchId, args.itemId, args.isQrSlate)
    },
  )

  ipcMain.handle(
    'batchQrImport:splitBefore',
    (_event, args: { projectId: number; batchId: string; itemId: number; studentId: number }) => {
      assertProjectId(args?.projectId)
      assertBatchId(args?.batchId)
      return splitBefore(getDb(), args.projectId, args.batchId, args.itemId, args.studentId)
    },
  )

  ipcMain.handle(
    'batchQrImport:mergeSequences',
    (_event, args: { projectId: number; batchId: string; sequenceIds: string[]; studentId: number }) => {
      assertProjectId(args?.projectId)
      assertBatchId(args?.batchId)
      return mergeSequences(getDb(), args.projectId, args.batchId, args.sequenceIds, args.studentId)
    },
  )

  ipcMain.handle(
    'batchQrImport:skipItem',
    async (_event, args: { projectId: number; batchId: string; itemId: number }) => {
      assertProjectId(args?.projectId)
      assertBatchId(args?.batchId)
      return skipItem(getDb(), args.projectId, args.batchId, args.itemId)
    },
  )

  ipcMain.handle(
    'batchQrImport:commit',
    async (event, args: { projectId: number; batchId: string }) => {
      assertProjectId(args?.projectId)
      assertBatchId(args?.batchId)
      return commitReadyPhotos(event.sender, args.projectId, args.batchId)
    },
  )
}
