import { app, ipcMain, BrowserWindow } from 'electron'
import chokidar, { FSWatcher } from 'chokidar'
import { constants, existsSync, mkdirSync } from 'fs'
import { copyFile, mkdir, stat as statFile, unlink } from 'fs/promises'
import { basename, dirname, extname, join, parse, resolve } from 'path'
import { and, eq } from 'drizzle-orm'
import { exiftool } from 'exiftool-vendored'
import { getDb, getPhotosDir } from '../db'
import {
  capturesTable,
  classesTable,
  imageFilesTable,
  photosTable,
  projectsTable,
  qrMarkersTable,
  studentsTable,
  groupsTable,
  wirelessAssignmentEventsTable,
  wirelessAssignmentQueueTable,
  wirelessStudentSelectionEventsTable,
  settingsTable,
} from '../db/schema'
import { getSetting, notifyLiveUploadJobQueued, setSetting } from './upload'
import {
  extractStudentReference,
  formatGroupPhotoName,
  formatStudentFolderName,
  formatStudentPhotoName,
  formatUnifiedStudentPhotoName,
} from '../lib/photoFileNaming'
import { copyManagedCaptureFile } from '../lib/managedCaptureCopy'
import { readQrFromImage, type QrResult } from '../lib/qrReader'
import { createLocalPreviewUrl } from '../lib/localPreviewProtocol'
import { generateLivePreview, getLivePreviewCacheDir } from '../lib/livePreview'
import { readStableFile, waitForStableFile } from '../lib/fileStability'
import {
  finishImagePipelineTrace,
  getImagePipelinePreviewContext,
  markImagePipeline,
  markImagePipelinePreviewSuperseded,
  markImagePipelineRendererStage,
  retainImagePipelineTraceForPaint,
  setImagePipelineBurstContext,
  startImagePipelineTrace,
} from '../lib/imagePipelineDiagnostics'
import {
  advanceSequence,
  clearManualStudent,
  createSequenceState,
  getCameraSequenceState,
  getWirelessSpoolCameraId,
  registerCapturePath,
  resolveQueuedPortraitTarget,
  snapshotCaptureTarget,
  setManualStudent,
  sortCaptureFiles,
  OrderedCaptureQueue,
  type CaptureFile,
  type CaptureAssignmentSource,
  type SequenceState,
} from '../lib/photoSequence'
import type {
  ActiveCaptureTargetEvent,
  DroppedCaptureBatchResult,
  DroppedCaptureFileResult,
  DroppedGroupCaptureBatchResult,
  ImagePipelineRendererStage,
  Photo,
  Student,
  WirelessSelectionChangedEvent,
} from '../../shared/types'
import {
  createWatchedPhotoStore,
  processWatchedPhoto,
  type WatchedPhotoResult,
} from '../lib/watchedPhotoProcessor'
import {
  hasProcessedCaptureSource,
  hasProcessedQrMarkerSource,
  findCapturePairAssignment,
  mirrorPhotoAsCapture,
  recordQrMarker,
  recordRawCapture,
  recordGroupCapture,
} from '../lib/captureRepository'
import { getCaptureFileRole, normalizeBaseFilename } from '../lib/capturePairing'
import {
  ensureProjectStorageLayout,
  getPhotoSystemLayout,
  getProjectStorageLayout,
} from '../lib/storageLayout'
import { NewestLivePreviewScheduler } from '../lib/livePreviewScheduler'
import { resolveWatchFolders } from '../lib/watchFolders'
import { persistRawAtMarkerBoundary } from '../lib/rawMarkerPersistence'
import {
  getGroupPhotoFolder,
  getPersonPhotoFolder,
  getUnassignedPhotoFolder,
} from '../lib/projectPhotoStorage'
import { relocateManagedPhotoFiles, type PhotoPathMap } from '../lib/managedPhotoRelocation'
import { stopWirelessSpoolForProject, stopWirelessSpoolForShutdown } from './wirelessSpool'
import {
  decideWirelessPortraitAssignment,
  WIRELESS_CAMERA_CLOCK_SKEW_LIMIT_MS,
} from '../lib/wirelessAssignmentSafety'
import {
  DEFAULT_WIRELESS_ASSIGNMENT_GRACE_MS,
  WIRELESS_FUTURE_CLOCK_SKEW_MS,
  WIRELESS_MAX_TRANSFER_AGE_MS,
  resolveWirelessStudentSelection,
  type WirelessStudentSelectionEvent as SelectionTimelineEvent,
} from '../lib/wirelessSelectionAssignment'

const FLUSH_DELAY_MS = 50
const WIRELESS_REORDER_WINDOW_MS = 2_000
const MARKER_MATE_TOLERANCE_MS = 120_000
const wirelessAssignmentTimers = new Map<string, NodeJS.Timeout>()

function markerMateSettingKey(projectId: number, fileName: string): string {
  return `qr_marker_mates:${projectId}:${encodeURIComponent(normalizeBaseFilename(fileName))}`
}

function readMarkerMateTimes(projectId: number, fileName: string): number[] {
  const raw = getSetting(markerMateSettingKey(projectId, fileName))
  if (!raw) return []
  try {
    const values = JSON.parse(raw)
    return Array.isArray(values)
      ? values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
      : []
  } catch {
    return []
  }
}

function rememberQrMarkerMate(projectId: number, capture: CaptureFile): void {
  const cutoff = capture.capturedAtMs - MARKER_MATE_TOLERANCE_MS
  const times = readMarkerMateTimes(projectId, capture.fileName)
    .filter((value) => value >= cutoff)
  times.push(capture.capturedAtMs)
  setSetting(markerMateSettingKey(projectId, capture.fileName), JSON.stringify(times.slice(-20)))
  const db = getDb()
  const provisionalRawMates = db
    .select()
    .from(capturesTable)
    .where(and(
      eq(capturesTable.projectId, projectId),
      eq(capturesTable.baseFilename, normalizeBaseFilename(capture.fileName)),
    ))
    .all()
    .filter((candidate) =>
      candidate.studentId === null
      && candidate.pairingStatus === 'raw_only'
      && Math.abs(Date.parse(candidate.capturedAt) - capture.capturedAtMs) <= MARKER_MATE_TOLERANCE_MS)
  for (const candidate of provisionalRawMates) {
    setSetting(`quarantined_capture_pair:${candidate.id}`, '1')
  }
}

function hasQrMarkerMate(projectId: number, capture: CaptureFile): boolean {
  return readMarkerMateTimes(projectId, capture.fileName)
    .some((value) => Math.abs(value - capture.capturedAtMs) <= MARKER_MATE_TOLERANCE_MS)
}

interface WatchSession {
  watcher: FSWatcher | null
  pendingFiles: CaptureFile[]
  pendingEnqueues: Set<Promise<unknown>>
  flushTimer: NodeJS.Timeout | null
  processing: Promise<void>
  persistence: Promise<void>
  pendingPersistences: Set<Promise<void>>
  previewScheduler: NewestLivePreviewScheduler
  seenPaths: Set<string>
  sequenceState: SequenceState
  cameraSequenceStates: Map<string, SequenceState>
  wirelessPendingFiles: Map<string, Array<{
    filePath: string
    diagnosticId: string
    target: ReturnType<typeof snapshotCaptureTarget>
    receivedAtMs: number
  }>>
  wirelessFlushTimers: Map<string, NodeJS.Timeout>
  nextArrivalOrder: number
  orderedCaptures: OrderedCaptureQueue<CaptureFile>
  awaitDurability: boolean
}

type CaptureProcessingStatus = 'imported' | 'duplicate' | 'unmatched'

interface EnqueueCaptureOptions {
  session?: WatchSession
  selectedStudentId?: number | null
  assignmentSource?: CaptureAssignmentSource
  arrivalOrder?: number
  selectedGroupId?: number | null
  strictStudentOwnership?: boolean
  cameraId?: string
  wirelessReceivedAtMs?: number
  deferFlush?: boolean
  processImmediately?: boolean
}

// Active watchers: projectId → watcher session
const watchers = new Map<number, WatchSession>()
const pendingManualTargets = new Map<number, number>()
const pendingGroupTargets = new Map<number, number>()
const activeDropBatches = new Set<Promise<unknown>>()
const dropCapabilityTokens = new Map<number, string>()
let dropBatchTail: Promise<void> = Promise.resolve()
let desktopRetiring = false

function createWatchSession(
  watcher: FSWatcher | null,
  sequenceState: SequenceState = createSequenceState(),
  awaitDurability = false,
): WatchSession {
  return {
    watcher,
    pendingFiles: [],
    pendingEnqueues: new Set(),
    flushTimer: null,
    processing: Promise.resolve(),
    persistence: Promise.resolve(),
    pendingPersistences: new Set(),
    previewScheduler: new NewestLivePreviewScheduler(),
    seenPaths: new Set(),
    sequenceState,
    cameraSequenceStates: new Map(),
    wirelessPendingFiles: new Map(),
    wirelessFlushTimers: new Map(),
    nextArrivalOrder: 0,
    orderedCaptures: new OrderedCaptureQueue<CaptureFile>(),
    awaitDurability,
  }
}

function sequenceStateForCamera(
  session: WatchSession,
  cameraId: string | undefined,
): SequenceState {
  if (!cameraId) return session.sequenceState
  return getCameraSequenceState(
    session.cameraSequenceStates,
    cameraId,
    session.sequenceState.manualStudentId,
  )
}

function sequenceStateForCapture(session: WatchSession, capture: CaptureFile): SequenceState {
  return sequenceStateForCamera(session, capture.cameraId)
}

function wirelessCameraIdFromPath(filePath: string): string | undefined {
  return getWirelessSpoolCameraId(filePath)
}

async function flushWirelessCameraBatch(
  projectId: number,
  session: WatchSession,
  cameraId: string,
): Promise<void> {
  const timer = session.wirelessFlushTimers.get(cameraId)
  if (timer) clearTimeout(timer)
  session.wirelessFlushTimers.delete(cameraId)
  const files = session.wirelessPendingFiles.get(cameraId)?.splice(0) ?? []
  session.wirelessPendingFiles.delete(cameraId)
  if (files.length === 0) return

  const completions = files.map((file) => {
    const task = enqueueCapture(projectId, file.filePath, file.diagnosticId, {
      session,
      cameraId,
      selectedStudentId: file.target.source === 'manual' ? file.target.studentId : null,
      assignmentSource: file.target.source === 'manual' ? 'manual' : 'none',
      wirelessReceivedAtMs: file.receivedAtMs,
      deferFlush: true,
    })
    let completion: Promise<void>
    completion = task
      .then(() => undefined)
      .catch((error) => {
        console.error(`[Watcher] Could not queue wireless capture ${file.filePath}`, error)
      })
      .finally(() => session.pendingEnqueues.delete(completion))
    session.pendingEnqueues.add(completion)
    return completion
  })
  await Promise.all(completions)
  if (session.pendingFiles.length > 0) scheduleFlush(projectId)
}

function queueWirelessCapture(
  projectId: number,
  session: WatchSession,
  cameraId: string,
  filePath: string,
  diagnosticId: string,
): void {
  const sequenceState = sequenceStateForCamera(session, cameraId)
  const pending = session.wirelessPendingFiles.get(cameraId) ?? []
  pending.push({
    filePath,
    diagnosticId,
    target: snapshotCaptureTarget(sequenceState, pendingManualTargets.get(projectId)),
    receivedAtMs: Date.now(),
  })
  session.wirelessPendingFiles.set(cameraId, pending)
  if (!session.wirelessFlushTimers.has(cameraId)) {
    const timer = setTimeout(() => {
      void flushWirelessCameraBatch(projectId, session, cameraId).catch((error) => {
        console.error(`[Watcher] Could not flush wireless camera ${cameraId}`, error)
      })
    }, WIRELESS_REORDER_WINDOW_MS)
    session.wirelessFlushTimers.set(cameraId, timer)
  }
}

export async function stopAllWatchersForRetirement(): Promise<void> {
  desktopRetiring = true
  await stopWirelessSpoolForShutdown()
  for (const timer of wirelessAssignmentTimers.values()) clearTimeout(timer)
  wirelessAssignmentTimers.clear()
  // Drop ingestion uses isolated sessions rather than entries in `watchers`.
  // Retirement must wait for those sessions too, otherwise the database and
  // managed originals could be removed while a drop is still copying them.
  await drainDroppedCaptureBatches()
  const sessionEntries = [...watchers.entries()]
  const sessions = sessionEntries.map(([, session]) => session)
  watchers.clear()
  for (const [projectId, session] of sessionEntries) {
    if (session.flushTimer) clearTimeout(session.flushTimer)
    session.flushTimer = null
    session.pendingFiles = []
    for (const timer of session.wirelessFlushTimers.values()) clearTimeout(timer)
    session.wirelessFlushTimers.clear()
    await Promise.all([...session.wirelessPendingFiles.keys()].map((cameraId) =>
      flushWirelessCameraBatch(projectId, session, cameraId)))
    await Promise.allSettled([...session.pendingEnqueues])
  }
  await Promise.allSettled(
    sessions
      .map((session) => session.watcher)
      .filter((watcher): watcher is FSWatcher => watcher !== null)
      .map((watcher) => watcher.close()),
  )
  await Promise.allSettled(sessions.map((session) => session.processing))
  await Promise.allSettled(sessions.map((session) => session.persistence))
  await Promise.allSettled(sessions.flatMap((session) => [...session.pendingPersistences]))
  await Promise.allSettled(sessions.map((session) => session.previewScheduler.waitForIdle()))
}

export async function stopAllWatchersForShutdown(): Promise<void> {
  const projectIds = [...watchers.keys()]
  const results = await Promise.allSettled(projectIds.map((projectId) =>
    stopProjectWatcher(projectId, { drain: true, clearTarget: true })))
  const failures = results
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map((result) => result.reason)
  if (failures.length > 0) {
    throw new AggregateError(failures, 'One or more Watch Folder sessions failed to drain')
  }
  for (const timer of wirelessAssignmentTimers.values()) clearTimeout(timer)
  wirelessAssignmentTimers.clear()
  await drainDroppedCaptureBatches()
}

export function enableWatchersAfterSignIn(): void {
  desktopRetiring = false
}

function queueDroppedCaptureBatch(
  projectId: number,
  studentId: number,
  filePaths: string[],
): Promise<DroppedCaptureBatchResult> {
  // Serializing batches makes source-path dedupe and JPEG/RAW pairing
  // deterministic when a photographer drops files again before the first
  // batch has finished persisting.
  const batch = dropBatchTail.then(() => ingestDroppedFiles(projectId, studentId, filePaths))
  dropBatchTail = batch.then(
    () => undefined,
    () => undefined,
  )
  activeDropBatches.add(batch)
  void batch.finally(() => activeDropBatches.delete(batch)).catch(() => {})
  return batch
}

function queueDroppedGroupCaptureBatch(
  projectId: number,
  groupId: number,
  filePaths: string[],
): Promise<DroppedGroupCaptureBatchResult> {
  const batch = dropBatchTail.then(() => ingestDroppedGroupFiles(projectId, groupId, filePaths))
  dropBatchTail = batch.then(
    () => undefined,
    () => undefined,
  )
  activeDropBatches.add(batch)
  void batch.finally(() => activeDropBatches.delete(batch)).catch(() => {})
  return batch
}

async function drainDroppedCaptureBatches(): Promise<void> {
  while (activeDropBatches.size > 0) {
    await Promise.allSettled([...activeDropBatches])
  }
}

function getMainWindow(): BrowserWindow | null {
  const wins = BrowserWindow.getAllWindows()
  return wins.length > 0 ? wins[0] : null
}

function safeFolderName(value: string): string {
  return value.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').slice(0, 120) || 'Unknown'
}

function looksLikeSmartShooterName(fileName: string): boolean {
  const stem = basename(fileName, extname(fileName))
  return /^[^_]+_[^_]+_[^_]+_[^_]+(?:[-_].*)?$/.test(stem)
}

function captureTimestamp(stat: Awaited<ReturnType<typeof statFile>>): number {
  if (Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0) return stat.birthtimeMs
  if (Number.isFinite(stat.mtimeMs) && stat.mtimeMs > 0) return stat.mtimeMs
  return Date.now()
}

async function wirelessCaptureTimestamp(
  filePath: string,
  stat: Awaited<ReturnType<typeof statFile>>,
  cameraId: string | undefined,
): Promise<{ capturedAtMs: number; exifCapturedAtMs: number | null }> {
  const fallback = captureTimestamp(stat)
  if (!cameraId) return { capturedAtMs: fallback, exifCapturedAtMs: null }
  try {
    const metadata = await exiftool.read(filePath)
    const captureDate = metadata.DateTimeOriginal
    const timestamp = captureDate?.toMillis()
    return typeof timestamp === 'number' && Number.isFinite(timestamp)
      ? { capturedAtMs: timestamp, exifCapturedAtMs: timestamp }
      : { capturedAtMs: fallback, exifCapturedAtMs: null }
  } catch {
    return { capturedAtMs: fallback, exifCapturedAtMs: null }
  }
}

function wirelessAssignmentTimerKey(projectId: number, cameraId: string): string {
  return `${projectId}:${cameraId}`
}

function wirelessAssignmentGraceMs(projectId: number): number {
  const configured = Number(getSetting(`wireless_assignment_grace_ms:${projectId}`))
  return [15_000, 30_000, 45_000, 60_000].includes(configured)
    ? configured
    : DEFAULT_WIRELESS_ASSIGNMENT_GRACE_MS
}

function readWirelessSelectionEvents(
  projectId: number,
): SelectionTimelineEvent[] {
  return getDb().select().from(wirelessStudentSelectionEventsTable)
    .where(eq(wirelessStudentSelectionEventsTable.projectId, projectId))
    .all()
    .map((event) => ({
      id: event.id,
      cameraId: event.cameraId,
      studentId: event.studentId,
      mode: event.mode,
      selectedAtMs: event.selectedAtMs,
    }))
}

function currentWirelessSelection(
  events: SelectionTimelineEvent[],
  cameraId: string,
  nowMs = Date.now(),
): SelectionTimelineEvent | null {
  return events
    .filter((event) =>
      (event.cameraId === '*' || event.cameraId === cameraId)
      && event.selectedAtMs <= nowMs)
    .sort((left, right) =>
      left.selectedAtMs - right.selectedAtMs
      || Number(left.cameraId === cameraId) - Number(right.cameraId === cameraId)
      || left.id - right.id)
    .at(-1) ?? null
}

function recordWirelessSelection(
  projectId: number,
  cameraId: string,
  studentId: number | null,
  selectedAtMs = Date.now(),
): SelectionTimelineEvent {
  const db = getDb()
  const createdAt = new Date().toISOString()
  const mode = studentId === null ? 'qr' : 'selection'
  const row = db.insert(wirelessStudentSelectionEventsTable).values({
    projectId,
    cameraId,
    studentId,
    mode,
    selectedAtMs,
    createdAt,
  }).returning().get()
  getMainWindow()?.webContents.send('wirelessSelection:changed', {
    projectId,
    cameraId,
    studentId,
    mode,
    selectedAtMs,
  } satisfies WirelessSelectionChangedEvent)
  const pendingCameras = new Set(getDb().select({
    cameraId: wirelessAssignmentQueueTable.cameraId,
  }).from(wirelessAssignmentQueueTable).where(and(
    eq(wirelessAssignmentQueueTable.projectId, projectId),
    eq(wirelessAssignmentQueueTable.state, 'pending'),
  )).all().map((item) => item.cameraId))
  for (const pendingCameraId of pendingCameras) {
    void resolveWirelessAssignments(projectId, pendingCameraId).catch((error) => {
      console.error(`[Watcher] Could not resolve selections for ${pendingCameraId}`, error)
      scheduleWirelessAssignmentResolution(projectId, pendingCameraId)
    })
  }
  return {
    id: row.id,
    cameraId: row.cameraId,
    studentId: row.studentId,
    mode: row.mode,
    selectedAtMs: row.selectedAtMs,
  }
}

function clearWirelessAssignmentTimer(projectId: number, cameraId: string): void {
  const key = wirelessAssignmentTimerKey(projectId, cameraId)
  const timer = wirelessAssignmentTimers.get(key)
  if (timer) clearTimeout(timer)
  wirelessAssignmentTimers.delete(key)
}

function insertWirelessAssignmentEvent(
  db: ReturnType<typeof getDb>,
  input: {
    projectId: number
    cameraId: string
    photoId?: number | null
    fileName: string
    eventType: 'hold' | 'late_qr_resolution' | 'manual_assignment' | 'uncertain' | 'qr_marker'
    fromStudentId?: number | null
    toStudentId?: number | null
    details?: string
    eventAt?: string
  },
): void {
  db.insert(wirelessAssignmentEventsTable).values({
    ...input,
    photoId: input.photoId ?? null,
    fromStudentId: input.fromStudentId ?? null,
    toStudentId: input.toStudentId ?? null,
    details: input.details ?? null,
    eventAt: input.eventAt ?? new Date().toISOString(),
  }).run()
}

function publishWirelessAssignmentUpdate(
  win: BrowserWindow | null,
  projectId: number,
  photoId: number,
): void {
  win?.webContents.send('photo:unmatched', {
    projectId,
    photoId,
    filePath: '',
    fileName: '',
    reason: 'Wireless capture assignment status changed.',
  })
}

function scheduleWirelessAssignmentResolution(
  projectId: number,
  cameraId: string,
): void {
  const db = getDb()
  const pending = db.select({
    createdAt: wirelessAssignmentQueueTable.createdAt,
  }).from(wirelessAssignmentQueueTable).where(and(
    eq(wirelessAssignmentQueueTable.projectId, projectId),
    eq(wirelessAssignmentQueueTable.cameraId, cameraId),
    eq(wirelessAssignmentQueueTable.state, 'pending'),
  )).all()
  clearWirelessAssignmentTimer(projectId, cameraId)
  if (pending.length === 0) return

  const earliestDeadline = Math.min(...pending.map((row) =>
    Date.parse(row.createdAt) + wirelessAssignmentGraceMs(projectId)))
  const delay = Math.max(1_000, earliestDeadline - Date.now())
  const key = wirelessAssignmentTimerKey(projectId, cameraId)
  const timer = setTimeout(() => {
    wirelessAssignmentTimers.delete(key)
    void resolveWirelessAssignments(projectId, cameraId).catch((error) => {
      console.error(`[Watcher] Could not resolve wireless assignments for ${key}`, error)
      scheduleWirelessAssignmentResolution(projectId, cameraId)
    })
  }, delay)
  timer.unref?.()
  wirelessAssignmentTimers.set(key, timer)
}

async function assignWirelessPortrait(
  db: ReturnType<typeof getDb>,
  assignment: typeof wirelessAssignmentQueueTable.$inferSelect,
  student: typeof studentsTable.$inferSelect,
  resolution: { mode: 'qr' | 'selection'; evidenceAt: string },
  win: BrowserWindow | null,
): Promise<void> {
  const photo = db.select().from(photosTable)
    .where(eq(photosTable.id, assignment.photoId)).get()
  const project = db.select().from(projectsTable)
    .where(eq(projectsTable.id, assignment.projectId)).get()
  if (!photo || !project || project.finishedAt) {
    const reason = project?.finishedAt
      ? 'Project is finished; this capture needs manual review.'
      : 'The local photo record is no longer available.'
    db.update(wirelessAssignmentQueueTable)
      .set({ state: 'uncertain', reason, updatedAt: new Date().toISOString() })
      .where(eq(wirelessAssignmentQueueTable.id, assignment.id))
      .run()
    insertWirelessAssignmentEvent(db, {
      projectId: assignment.projectId,
      cameraId: assignment.cameraId,
      photoId: assignment.photoId,
      fileName: assignment.fileName,
      eventType: 'uncertain',
      toStudentId: student.id,
      details: reason,
    })
    publishWirelessAssignmentUpdate(win, assignment.projectId, assignment.photoId)
    return
  }

  const capture = db.select().from(capturesTable)
    .where(eq(capturesTable.legacyPhotoId, photo.id)).get()
  const imageFiles = capture
    ? db.select().from(imageFilesTable)
      .where(eq(imageFilesTable.captureId, capture.id)).all()
    : []
  if (photo.uploadStatus || photo.fileUrl || imageFiles.some((file) =>
    file.uploadStatus || file.fileUrl)) {
    const reason = 'The capture started cloud synchronization before sequence resolution; manual review is required.'
    db.update(wirelessAssignmentQueueTable)
      .set({ state: 'uncertain', reason, updatedAt: new Date().toISOString() })
      .where(eq(wirelessAssignmentQueueTable.id, assignment.id))
      .run()
    insertWirelessAssignmentEvent(db, {
      projectId: assignment.projectId,
      cameraId: assignment.cameraId,
      photoId: assignment.photoId,
      fileName: assignment.fileName,
      eventType: 'uncertain',
      toStudentId: student.id,
      details: reason,
    })
    publishWirelessAssignmentUpdate(win, assignment.projectId, assignment.photoId)
    return
  }

  const updatedAt = new Date().toISOString()
  const classRow = db.select().from(classesTable).where(eq(classesTable.id, student.classId)).get()
  const destinationDir = project.photoStoragePolicyVersion === 2
    ? getPersonPhotoFolder(
      getPhotosDir(), project, classRow?.className ?? 'Unassigned Class', student,
    )
    : join(getPhotosDir(), String(assignment.projectId), student.generatedStudentId)
  const desiredFileNames = new Map<string, string>()
  if (project.photoStoragePolicyVersion === 2) {
    for (const file of imageFiles) {
      desiredFileNames.set(
        resolve(file.storedPath),
        formatUnifiedStudentPhotoName(
          student.firstName, student.lastName, student.generatedStudentId, file.originalFilename,
        ),
      )
    }
    if (!desiredFileNames.has(resolve(photo.filePath))) {
      desiredFileNames.set(
        resolve(photo.filePath),
        formatUnifiedStudentPhotoName(
          student.firstName, student.lastName, student.generatedStudentId, photo.fileName,
        ),
      )
    }
  }
  const commitAssignment = (pathMap: PhotoPathMap = new Map(), journalKey?: string) => {
    const storedPath = pathMap.get(resolve(photo.filePath)) ?? photo.filePath
    db.transaction((tx) => {
      tx.update(photosTable)
        .set({
          studentId: student.id,
          filePath: storedPath,
          fileName: basename(storedPath),
          isMatched: true,
        })
        .where(eq(photosTable.id, photo.id))
        .run()
      if (capture) {
        tx.update(capturesTable)
          .set({
            studentId: student.id,
            classId: student.classId,
            assignmentLocked: false,
            pairingStatus: project.photoStoragePolicyVersion === 2 && imageFiles.some(f => f.fileRole === 'RAW') ? 'complete' : 'jpeg_only',
            updatedAt,
          })
          .where(eq(capturesTable.id, capture.id))
          .run()
        for (const file of imageFiles) {
          tx.update(imageFilesTable)
            .set({
              storedPath: project.photoStoragePolicyVersion === 2
                ? pathMap.get(resolve(file.storedPath)) ?? file.storedPath
                : storedPath,
            })
            .where(eq(imageFilesTable.id, file.id))
            .run()
        }
      }
      tx.update(wirelessAssignmentQueueTable)
        .set({
          state: 'assigned',
          assignedStudentId: student.id,
          reason: resolution.mode === 'selection'
            ? 'Assigned from the saved student-selection interval for this camera.'
            : 'Assigned from the same camera’s EXIF-ordered QR timeline.',
          updatedAt,
        })
        .where(eq(wirelessAssignmentQueueTable.id, assignment.id))
        .run()
      tx.insert(wirelessAssignmentEventsTable).values({
        projectId: assignment.projectId,
        cameraId: assignment.cameraId,
        photoId: assignment.photoId,
        fileName: assignment.fileName,
        eventType: 'late_qr_resolution',
        fromStudentId: null,
        toStudentId: student.id,
        details: resolution.mode === 'selection'
          ? `Resolved by selection recorded at ${resolution.evidenceAt}; captured ${new Date(assignment.capturedAtMs!).toISOString()}.`
          : `Resolved by QR marker received at ${resolution.evidenceAt}; captured ${new Date(assignment.capturedAtMs!).toISOString()}.`,
        eventAt: updatedAt,
      }).run()
      if (journalKey) tx.delete(settingsTable).where(eq(settingsTable.key, journalKey)).run()
    })
  }
  if (project.photoStoragePolicyVersion === 2) {
    await relocateManagedPhotoFiles(
      db,
      getPhotosDir(),
      [photo.filePath, ...imageFiles.map((file) => file.storedPath)],
      destinationDir,
      commitAssignment,
      desiredFileNames,
    )
  } else {
    const storedPath = await copyToProjectFolder(photo.filePath, photo.fileName, destinationDir)
    commitAssignment(new Map([[resolve(photo.filePath), storedPath]]))
  }

  const winNow = win ?? getMainWindow()
  winNow?.webContents.send('photo:reassigned', {
    photoId: photo.id,
    projectId: assignment.projectId,
    fromStudentId: null,
    toStudentId: student.id,
  })
  if (capture) {
    winNow?.webContents.send('capture:updated', {
      projectId: assignment.projectId,
      captureId: capture.id,
      studentId: student.id,
    })
  }
  notifyLiveUploadJobQueued(assignment.projectId)
}

async function resolveWirelessAssignments(
  projectId: number,
  cameraId: string,
): Promise<void> {
  const db = getDb()
  const win = getMainWindow()
  const pending = db.select().from(wirelessAssignmentQueueTable).where(and(
    eq(wirelessAssignmentQueueTable.projectId, projectId),
    eq(wirelessAssignmentQueueTable.cameraId, cameraId),
    eq(wirelessAssignmentQueueTable.state, 'pending'),
  )).all()
  const markerRows = db.select().from(qrMarkersTable).where(and(
    eq(qrMarkersTable.projectId, projectId),
    eq(qrMarkersTable.cameraId, cameraId),
  )).all()
  const markers = markerRows.map((marker) => ({
    id: marker.id,
    cameraId: marker.cameraId ?? '',
    studentId: marker.studentId,
    capturedAtMs: Date.parse(marker.capturedAt),
    receivedAtMs: Date.parse(marker.receivedAt),
  }))
  const selectionEvents = readWirelessSelectionEvents(projectId)
  const nowMs = Date.now()

  for (const assignment of pending) {
    const receivedAtMs = assignment.receivedAtMs ?? Date.parse(assignment.createdAt)
    const selection = resolveWirelessStudentSelection({
      cameraId,
      capturedAtMs: assignment.capturedAtMs,
      receivedAtMs,
      nowMs,
      events: selectionEvents,
    })
    if (selection.mode === 'uncertain') {
      db.update(wirelessAssignmentQueueTable)
        .set({ state: 'uncertain', reason: selection.reason, updatedAt: new Date().toISOString() })
        .where(eq(wirelessAssignmentQueueTable.id, assignment.id))
        .run()
      insertWirelessAssignmentEvent(db, {
        projectId,
        cameraId,
        photoId: assignment.photoId,
        fileName: assignment.fileName,
        eventType: 'uncertain',
        details: selection.reason,
      })
      publishWirelessAssignmentUpdate(win, projectId, assignment.photoId)
      continue
    }
    if (selection.mode === 'selection') {
      const student = db.select().from(studentsTable).where(and(
        eq(studentsTable.projectId, projectId),
        eq(studentsTable.id, selection.studentId),
      )).get()
      if (!student) {
        const reason = 'The saved student-selection interval points to a student no longer in this project.'
        db.update(wirelessAssignmentQueueTable)
          .set({ state: 'uncertain', reason, updatedAt: new Date().toISOString() })
          .where(eq(wirelessAssignmentQueueTable.id, assignment.id))
          .run()
        insertWirelessAssignmentEvent(db, {
          projectId,
          cameraId,
          photoId: assignment.photoId,
          fileName: assignment.fileName,
          eventType: 'uncertain',
          details: reason,
        })
        publishWirelessAssignmentUpdate(win, projectId, assignment.photoId)
        continue
      }
      const event = selection.event
      await assignWirelessPortrait(db, assignment, student, {
        mode: 'selection',
        evidenceAt: new Date(event.selectedAtMs).toISOString(),
      }, win)
      continue
    }

    const decision = decideWirelessPortraitAssignment({
      cameraId,
      capturedAtMs: assignment.capturedAtMs,
      firstSeenAtMs: Date.parse(assignment.createdAt),
      nowMs,
      markers,
    }, wirelessAssignmentGraceMs(projectId))
    if (decision.state === 'pending') {
      if (decision.reason !== assignment.reason) {
        db.update(wirelessAssignmentQueueTable)
          .set({ reason: decision.reason, updatedAt: new Date().toISOString() })
          .where(eq(wirelessAssignmentQueueTable.id, assignment.id))
          .run()
        publishWirelessAssignmentUpdate(win, projectId, assignment.photoId)
      }
      continue
    }
    if (decision.state === 'uncertain') {
      db.update(wirelessAssignmentQueueTable)
        .set({ state: 'uncertain', reason: decision.reason, updatedAt: new Date().toISOString() })
        .where(eq(wirelessAssignmentQueueTable.id, assignment.id))
        .run()
      insertWirelessAssignmentEvent(db, {
        projectId,
        cameraId,
        photoId: assignment.photoId,
        fileName: assignment.fileName,
        eventType: 'uncertain',
        details: decision.reason,
      })
      publishWirelessAssignmentUpdate(win, projectId, assignment.photoId)
      continue
    }
    const student = db.select().from(studentsTable).where(and(
      eq(studentsTable.projectId, projectId),
      eq(studentsTable.id, decision.marker.studentId),
    )).get()
    if (!student) {
      const reason = 'The QR marker points to a student no longer in this project.'
      db.update(wirelessAssignmentQueueTable)
        .set({ state: 'uncertain', reason, updatedAt: new Date().toISOString() })
        .where(eq(wirelessAssignmentQueueTable.id, assignment.id))
        .run()
      insertWirelessAssignmentEvent(db, {
        projectId,
        cameraId,
        photoId: assignment.photoId,
        fileName: assignment.fileName,
        eventType: 'uncertain',
        details: reason,
      })
      publishWirelessAssignmentUpdate(win, projectId, assignment.photoId)
      continue
    }
    await assignWirelessPortrait(
      db,
      assignment,
      student,
      {
        mode: 'qr',
        evidenceAt: new Date(decision.marker.receivedAtMs).toISOString(),
      },
      win,
    )
  }

  scheduleWirelessAssignmentResolution(projectId, cameraId)
}

function resumeWirelessAssignments(projectId: number): void {
  const db = getDb()
  const session = watchers.get(projectId)
  const selectionEvents = readWirelessSelectionEvents(projectId)
  const globalSelection = currentWirelessSelection(selectionEvents, '*')
  if (globalSelection?.mode === 'selection' && globalSelection.studentId !== null) {
    pendingManualTargets.set(projectId, globalSelection.studentId)
  } else {
    pendingManualTargets.delete(projectId)
  }
  if (session) {
    const markerRows = db.select().from(qrMarkersTable)
      .where(eq(qrMarkersTable.projectId, projectId))
      .all()
      .filter((marker) => marker.cameraId !== null)
    const byCamera = new Map<string, typeof markerRows>()
    for (const marker of markerRows) {
      if (!marker.cameraId) continue
      const cameraMarkers = byCamera.get(marker.cameraId) ?? []
      cameraMarkers.push(marker)
      byCamera.set(marker.cameraId, cameraMarkers)
    }
    const cameraIds = new Set([
      ...byCamera.keys(),
      ...selectionEvents.map((event) => event.cameraId).filter((cameraId) => cameraId !== '*'),
    ])
    for (const cameraId of cameraIds) {
      const state = sequenceStateForCamera(session, cameraId)
      const selection = currentWirelessSelection(selectionEvents, cameraId)
      if (selection?.mode === 'selection' && selection.studentId !== null) {
        setManualStudent(state, selection.studentId)
      } else {
        clearManualStudent(state)
        const markers = byCamera.get(cameraId) ?? []
        const latest = [...markers].sort((left, right) =>
          Date.parse(left.capturedAt) - Date.parse(right.capturedAt) || left.id - right.id).at(-1)
        state.activeStudentId = latest?.studentId ?? null
      }
    }
    const globalStudentId = globalSelection?.mode === 'selection'
      ? globalSelection.studentId
      : null
    if (globalStudentId !== null) setManualStudent(session.sequenceState, globalStudentId)
    else clearManualStudent(session.sequenceState)
  }
  const activeStudentId = pendingManualTargets.get(projectId)
    ?? session?.sequenceState.activeStudentId
    ?? null
  emitActiveStudentChanged(
    projectId,
    activeStudentId,
    activeStudentId === null
      ? 'none'
      : pendingManualTargets.has(projectId) ? 'manual' : 'qr',
  )
  const cameraIds = new Set(db.select({
    cameraId: wirelessAssignmentQueueTable.cameraId,
  }).from(wirelessAssignmentQueueTable).where(and(
    eq(wirelessAssignmentQueueTable.projectId, projectId),
    eq(wirelessAssignmentQueueTable.state, 'pending'),
  )).all().map((row) => row.cameraId))
  for (const cameraId of cameraIds) {
    void resolveWirelessAssignments(projectId, cameraId).catch((error) => {
      console.error(`[Watcher] Could not restore wireless camera queue ${cameraId}`, error)
      scheduleWirelessAssignmentResolution(projectId, cameraId)
    })
  }
}

function toStudentEvent(
  db: ReturnType<typeof getDb>,
  student: typeof studentsTable.$inferSelect,
): Student {
  const classRow = db.select().from(classesTable).where(eq(classesTable.id, student.classId)).get()
  return {
    id: student.id,
    projectId: student.projectId,
    classId: student.classId,
    className: classRow?.className ?? '',
    firstName: student.firstName,
    lastName: student.lastName,
    generatedStudentId: student.generatedStudentId,
    simpleQr: student.simpleQr,
    jsonQr: student.jsonQr,
    photoCount: 0,
    createdAt: student.createdAt,
    updatedAt: student.updatedAt,
  }
}

function emitActiveStudentChanged(
  projectId: number,
  studentId: number | null,
  source: ActiveCaptureTargetEvent['source'],
): void {
  getMainWindow()?.webContents.send('watcher:activeStudentChanged', {
    projectId,
    studentId,
    source,
  } satisfies ActiveCaptureTargetEvent)
}

function findProjectStudent(
  db: ReturnType<typeof getDb>,
  projectId: number,
  studentId: number,
): typeof studentsTable.$inferSelect | undefined {
  return db
    .select()
    .from(studentsTable)
    .where(and(eq(studentsTable.projectId, projectId), eq(studentsTable.id, studentId)))
    .get()
}

function findStudentByFilename(
  db: ReturnType<typeof getDb>,
  projectId: number,
  fileName: string,
): typeof studentsTable.$inferSelect | undefined {
  const students = db.select().from(studentsTable).where(eq(studentsTable.projectId, projectId)).all()
  const reference = extractStudentReference(fileName, students.map((student) => student.generatedStudentId))
  if (!reference) return undefined
  const normalizedReference = reference.trim().toLocaleLowerCase()
  return students.find((student) =>
    student.generatedStudentId.trim().toLocaleLowerCase() === normalizedReference)
}

function getStudentPhotoFolder(
  db: ReturnType<typeof getDb>,
  projectId: number,
  student: typeof studentsTable.$inferSelect,
): string {
  const project = db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get()
  const classRow = db.select().from(classesTable).where(eq(classesTable.id, student.classId)).get()
  return join(
    getPhotosDir(),
    safeFolderName(project?.schoolName ?? `Project ${projectId}`),
    safeFolderName(classRow?.className ?? 'Unassigned Class'),
    safeFolderName(formatStudentFolderName(
      student.firstName,
      student.lastName,
      student.generatedStudentId,
    )),
  )
}

function getProjectStorage(
  projectId: number,
  project: typeof projectsTable.$inferSelect,
) {
  // getPhotosDir() is the configured PHOTOS directory. Keep Jobs beside it
  // so custom storage roots do not silently send project originals elsewhere.
  return ensureProjectStorageLayout(
    getProjectStorageLayout(
      getPhotoSystemLayout(dirname(getPhotosDir())),
      projectId,
      project.schoolName,
    ),
  )
}

function sendUnmatchedResult(
  win: BrowserWindow | null,
  projectId: number,
  result: { filePath: string; fileName: string; reason: string; photoId?: number },
): void {
  win?.webContents.send('photo:unmatched', {
    ...result,
    projectId,
  })
}

let nextPreviewId = -1

async function emitLocalPreview(
  win: BrowserWindow | null,
  projectId: number,
  capture: CaptureFile,
  student: typeof studentsTable.$inferSelect,
  context: { filePath: string; fileName: string; capturedAt: string; sourceBuffer?: Buffer },
  previewPath: string,
): Promise<string | null> {
  const diagnosticId = capture.diagnosticId
  if (!diagnosticId) return null
  const previewUrl = createLocalPreviewUrl(previewPath, diagnosticId)
  markImagePipeline(
    diagnosticId,
    'preview prepared',
    `source=${previewUrl} artifact=${previewPath}`,
  )

  const preview: Photo = {
    id: nextPreviewId--,
    projectId,
    studentId: student.id,
    filePath: context.filePath,
    fileName: context.fileName,
    capturedAt: context.capturedAt,
    isMatched: true,
    thumbnailData: null,
    createdAt: context.capturedAt,
    previewKey: diagnosticId,
    previewUrl,
  }
  retainImagePipelineTraceForPaint(diagnosticId)
  win?.webContents.send('photo:matched', {
    photo: preview,
    student: toStudentEvent(getDb(), student),
    preview: true,
    previewKey: diagnosticId,
    pipeline: getImagePipelinePreviewContext(diagnosticId),
  })
  markImagePipeline(
    diagnosticId,
    'IPC event sent',
    `preview source=${previewUrl}`,
  )
  return previewUrl
}

async function prepareAndEmitLocalPreview(
  win: BrowserWindow | null,
  projectId: number,
  capture: CaptureFile,
  student: typeof studentsTable.$inferSelect,
  context: { filePath: string; fileName: string; capturedAt: string; sourceBuffer?: Buffer },
): Promise<string | null> {
  const previewKey = capture.diagnosticId ?? `${projectId}:${capture.filePath}`
  markImagePipeline(
    capture.diagnosticId,
    'preview preparation started',
    'strategy=libvips-reduced-artifact',
  )
  const previewPath = await generateLivePreview(context.filePath, {
    previewKey,
    cacheDir: getLivePreviewCacheDir(app.getPath('home')),
    sourceBuffer: context.sourceBuffer,
  })
  if (!previewPath) return null
  return emitLocalPreview(win, projectId, capture, student, context, previewPath)
}

function enqueueLocalPreview(
  scheduler: NewestLivePreviewScheduler,
  win: BrowserWindow | null,
  projectId: number,
  capture: CaptureFile,
  student: typeof studentsTable.$inferSelect,
  context: { filePath: string; fileName: string; capturedAt: string; sourceBuffer?: Buffer },
): null {
  // The trace must outlive the capture-processing loop because generation now
  // runs independently of persistence and may start after the loop advances.
  retainImagePipelineTraceForPaint(capture.diagnosticId)
  scheduler.enqueue({
    traceId: capture.diagnosticId,
    run: async () => {
      const previewUrl = await prepareAndEmitLocalPreview(
        win,
        projectId,
        capture,
        student,
        context,
      )
      if (!previewUrl) finishImagePipelineTrace(capture.diagnosticId)
    },
    supersede: () => markImagePipelinePreviewSuperseded(
      capture.diagnosticId,
      'superseded before live-preview generation',
    ),
  })
  return null
}

type PendingMatchedPhoto = Extract<WatchedPhotoResult, { kind: 'matched-pending' }>

async function handleQrMarker(
  projectId: number,
  capture: CaptureFile,
  session: WatchSession,
  db: ReturnType<typeof getDb>,
  win: BrowserWindow | null,
  qrResult: QrResult,
): Promise<CaptureProcessingStatus> {
  const sequenceState = sequenceStateForCapture(session, capture)
  rememberQrMarkerMate(projectId, capture)
  const normalizedQrStudentId = qrResult.studentId.trim().toLocaleLowerCase()
  const student = db
    .select()
    .from(studentsTable)
    .where(eq(studentsTable.projectId, projectId))
    .all()
    .find((candidate) =>
      candidate.generatedStudentId.trim().toLocaleLowerCase() === normalizedQrStudentId)

  const decision = advanceSequence(sequenceState, {
    kind: 'marker',
    studentId: student?.id ?? null,
    reference: qrResult.studentId,
  })
  if (decision.kind === 'review') {
    await recordUnmatched(db, win, projectId, capture, decision.reason)
    emitActiveStudentChanged(projectId, null, 'none')
    return 'unmatched'
  }
  if (!student) {
    await recordUnmatched(
      db,
      win,
      projectId,
      capture,
      `QR marker "${qrResult.studentId}" does not match a student in this project`,
    )
    return 'unmatched'
  }

  const marker = await persistQrMarker(db, projectId, student, capture)
  win?.webContents.send('photo:marker', {
    markerId: marker.id,
    fileName: capture.fileName,
    capturedAt: new Date(capture.capturedAtMs).toISOString(),
    student: toStudentEvent(db, student),
  })
  emitActiveStudentChanged(projectId, student.id, 'qr')
  console.log(`[Watcher] QR marker ${capture.fileName} → ${student.firstName} ${student.lastName}`)
  return 'imported'
}

async function handleWirelessQrMarker(
  projectId: number,
  capture: CaptureFile,
  session: WatchSession,
  db: ReturnType<typeof getDb>,
  win: BrowserWindow | null,
  qrResult: QrResult,
): Promise<CaptureProcessingStatus> {
  const cameraId = capture.cameraId
  if (!cameraId) return 'unmatched'
  if (!Number.isFinite(capture.wirelessExifCapturedAtMs)) {
    const reason = 'QR marker has no readable EXIF capture time; portraits from this camera will not be guessed.'
    await recordUnmatched(db, win, projectId, capture, reason, {
      cameraId,
      capturedAtMs: null,
      receivedAtMs: capture.wirelessReceivedAtMs ?? Date.now(),
      initialState: 'uncertain',
    })
    return 'unmatched'
  }
  const receivedAtMs = capture.wirelessReceivedAtMs ?? Date.now()
  const markerTimeMs = capture.wirelessExifCapturedAtMs!
  if (
    Math.abs(Date.now() - markerTimeMs) > WIRELESS_CAMERA_CLOCK_SKEW_LIMIT_MS
    || markerTimeMs > receivedAtMs + WIRELESS_FUTURE_CLOCK_SKEW_MS
    || receivedAtMs - markerTimeMs > WIRELESS_MAX_TRANSFER_AGE_MS
  ) {
    const reason = 'QR marker EXIF time is inconsistent with Mac receipt time; verify the camera clock.'
    await recordUnmatched(db, win, projectId, capture, reason, {
      cameraId,
      capturedAtMs: capture.wirelessExifCapturedAtMs!,
      receivedAtMs: capture.wirelessReceivedAtMs ?? Date.now(),
      initialState: 'uncertain',
    })
    return 'unmatched'
  }

  const normalizedQrStudentId = qrResult.studentId.trim().toLocaleLowerCase()
  const student = db
    .select()
    .from(studentsTable)
    .where(eq(studentsTable.projectId, projectId))
    .all()
    .find((candidate) =>
      candidate.generatedStudentId.trim().toLocaleLowerCase() === normalizedQrStudentId)

  if (!student) {
    const reason = `QR marker "${qrResult.studentId}" does not match a student in this project.`
    await recordUnmatched(db, win, projectId, capture, reason, {
      cameraId,
      capturedAtMs: capture.wirelessExifCapturedAtMs,
      receivedAtMs: capture.wirelessReceivedAtMs ?? Date.now(),
      initialState: 'uncertain',
    })
    return 'unmatched'
  }

  rememberQrMarkerMate(projectId, capture)
  const marker = await persistQrMarker(db, projectId, student, capture, cameraId)
  insertWirelessAssignmentEvent(db, {
    projectId,
    cameraId,
    fileName: capture.fileName,
    eventType: 'qr_marker',
    toStudentId: student.id,
    details: `Capture time ${new Date(capture.wirelessExifCapturedAtMs!).toISOString()}.`,
  })
  const cameraState = sequenceStateForCamera(session, cameraId)
  if (cameraState.manualStudentId === null) {
    const latestMarker = db.select().from(qrMarkersTable).where(and(
      eq(qrMarkersTable.projectId, projectId),
      eq(qrMarkersTable.cameraId, cameraId),
    )).all().sort((left, right) =>
      Date.parse(left.capturedAt) - Date.parse(right.capturedAt) || left.id - right.id).at(-1)
    cameraState.activeStudentId = latestMarker?.studentId ?? null
  }

  win?.webContents.send('photo:marker', {
    markerId: marker.id,
    fileName: capture.fileName,
    capturedAt: new Date(capture.wirelessExifCapturedAtMs!).toISOString(),
    student: toStudentEvent(db, student),
  })
  console.log(
    `[Watcher] Wireless QR marker ${capture.fileName} (${cameraId}) → ${student.firstName} ${student.lastName}`,
  )
  await resolveWirelessAssignments(projectId, cameraId)
  return 'imported'
}

async function handleWirelessCapture(
  projectId: number,
  capture: CaptureFile,
  session: WatchSession,
  db: ReturnType<typeof getDb>,
): Promise<CaptureProcessingStatus> {
  const win = getMainWindow()
  const cameraId = capture.cameraId
  if (!cameraId) return 'unmatched'
  const qrResult = await readQrFromImage(capture.filePath, capture.sourceBuffer)
  if (qrResult) {
    return handleWirelessQrMarker(projectId, capture, session, db, win, qrResult)
  }

  const timestamp = capture.wirelessExifCapturedAtMs
  const nowMs = Date.now()
  const invalidClock = Number.isFinite(timestamp)
    && Math.abs(nowMs - (timestamp as number)) > WIRELESS_CAMERA_CLOCK_SKEW_LIMIT_MS
  const initialState = !Number.isFinite(timestamp) || invalidClock
    ? 'uncertain'
    : 'pending'
  const reason = !Number.isFinite(timestamp)
    ? 'EXIF capture time is missing or unreadable; student assignment was not guessed.'
    : invalidClock
      ? 'Camera time differs from the Desktop clock by more than 24 hours.'
      : 'Waiting for the saved student-selection or same-camera QR timeline.'
  await recordUnmatched(db, win, projectId, capture, reason, {
    cameraId,
    capturedAtMs: Number.isFinite(timestamp) ? timestamp as number : null,
    receivedAtMs: capture.wirelessReceivedAtMs ?? Date.now(),
    initialState,
  })
  if (initialState === 'pending') {
    await resolveWirelessAssignments(projectId, cameraId)
  }
  return 'unmatched'
}

function createCaptureStore(
  db: ReturnType<typeof getDb>,
  capture: CaptureFile,
) {
  return createWatchedPhotoStore(db, capture.filePath, {
    strictStudentOwnership: capture.strictStudentOwnership,
  })
}

function enqueueMatchedPhotoPersistence(
  session: WatchSession,
  db: ReturnType<typeof getDb>,
  win: BrowserWindow | null,
  projectId: number,
  capture: CaptureFile,
  result: PendingMatchedPhoto,
): Promise<void> {
  const task = session.persistence.then(async () => {
    await session.previewScheduler.waitForIdle()
    const photo = await result.persist()
    await finishMatchedPhoto(
      db,
      win,
      photo,
      result.student,
      capture.diagnosticId,
      result.thumbnailData,
      { skipPreviewGeneration: true },
    )
    notifyLiveUploadJobQueued(projectId)
  })
  const handledTask = task.catch((error) => {
    // The source remains untouched and can be retried after a removable or
    // network-backed destination becomes available again.
    session.seenPaths.delete(capture.filePath)
    console.error(`[Watcher] Could not persist ${capture.filePath}; it will be retried`, error)
  })
  session.persistence = handledTask
  session.pendingPersistences.add(handledTask)
  void handledTask.finally(() => session.pendingPersistences.delete(handledTask)).catch(() => {})
  return task
}

export function registerWatcherHandlers() {
  const db = getDb()

  ipcMain.handle('imagePipeline:rendererStage', (_event, payload: unknown) => {
    if (!payload || typeof payload !== 'object') return { ok: false }
    const stage = payload as ImagePipelineRendererStage
    if (!stage.traceId || !stage.stage || !Number.isFinite(stage.atEpochMs)) {
      return { ok: false }
    }
    markImagePipelineRendererStage(stage)
    return { ok: true }
  })

  ipcMain.on('watcher:registerDropCapability', (event, token: unknown) => {
    if (typeof token !== 'string' || token.length < 32) return
    dropCapabilityTokens.set(event.sender.id, token)
    event.sender.once('destroyed', () => {
      if (dropCapabilityTokens.get(event.sender.id) === token) {
        dropCapabilityTokens.delete(event.sender.id)
      }
    })
  })

  ipcMain.handle('watcher:start', async (_e, { projectId }: { projectId: number }) => {
    if (desktopRetiring || getSetting('desktop_retired') === '1') {
      throw new Error('Cloud sync is disabled because this desktop was retired')
    }
    if (watchers.has(projectId)) return

    const [project] = db
      .select()
      .from(projectsTable)
      .where(eq(projectsTable.id, projectId))
      .all()

    if (!project?.watchFolder) {
      throw new Error('No watch folder configured for this project')
    }
    if (project.finishedAt) {
      throw new Error('This project is finished. Reopen it as a new local project before capturing more photos.')
    }

    const watchFolders = resolveWatchFolders(project.watchFolder, existsSync)
    if (watchFolders.mode === 'dual') {
      for (const folder of watchFolders.paths) mkdirSync(folder, { recursive: true })
    }
    const watcher = chokidar.watch(watchFolders.paths, {
      persistent: true,
      // Process files that were already written before the photographer
      // opened the project. The database/source-path checks below make this
      // safe across restarts and prevent duplicate imports.
      ignoreInitial: false,
    })

    const session = createWatchSession(
      watcher,
      createSequenceState(pendingManualTargets.get(projectId) ?? null),
    )
    watchers.set(projectId, session)

    watcher.on('add', (filePath) => {
      const diagnosticId = startImagePipelineTrace(filePath)
      // Capture identity synchronously with the filesystem event. Waiting for
      // file stability before taking this snapshot lets a fast roster click
      // move a JPEG/RAW into the next student's folder.
      const cameraId = wirelessCameraIdFromPath(filePath)
      if (cameraId) {
        queueWirelessCapture(projectId, session, cameraId, filePath, diagnosticId)
        return
      }
      const sequenceState = sequenceStateForCamera(session, cameraId)
      const target = snapshotCaptureTarget(
        sequenceState,
        pendingManualTargets.get(projectId),
      )
      const arrivalOrder = session.nextArrivalOrder++
      session.orderedCaptures.register(arrivalOrder)
      const enqueueTask = enqueueCapture(projectId, filePath, diagnosticId, {
        selectedStudentId: target.studentId,
        assignmentSource: target.source,
        cameraId,
        arrivalOrder,
        selectedGroupId: pendingGroupTargets.get(projectId) ?? null,
      })
      const completion = enqueueTask
        .then((status) => {
          if (status !== 'imported') {
            session.orderedCaptures.fail(arrivalOrder)
            void scheduleOrderedCaptureDrain(projectId, session)
          }
        })
        .catch((error) => {
          session.orderedCaptures.fail(arrivalOrder)
          void scheduleOrderedCaptureDrain(projectId, session)
          console.error(`[Watcher] Could not enqueue ${filePath}`, error)
        })
        .finally(() => session.pendingEnqueues.delete(completion))
      session.pendingEnqueues.add(completion)
    })
    watcher.on('error', (error) => {
      console.error(`[Watcher] Error for project ${projectId}`, error)
    })

    await new Promise<void>((resolveReady, rejectReady) => {
      const handleReady = () => {
        watcher.off('error', handleStartupError)
        resolveReady()
      }
      const handleStartupError = (error: Error) => {
        watcher.off('ready', handleReady)
        watchers.delete(projectId)
        void watcher.close()
        rejectReady(error)
      }

      watcher.once('ready', handleReady)
      watcher.once('error', handleStartupError)
    })

    resumeWirelessAssignments(projectId)
    console.log(
      `[Watcher] Started ${watchFolders.mode} watching for project ${projectId}: ${watchFolders.paths.join(', ')}`,
    )
  })

  ipcMain.handle('watcher:stop', async (_e, { projectId }: { projectId: number }) => {
    await stopProjectWatcher(projectId, { drain: true, clearTarget: true })
    console.log(`[Watcher] Stopped watching for project ${projectId}`)
  })

  ipcMain.handle('watcher:isRunning', (_e, { projectId }: { projectId: number }): boolean => {
    return watchers.has(projectId)
  })

  ipcMain.handle(
    'watcher:getActiveStudent',
    (_e, { projectId }: { projectId: number }): number | null => {
      const session = watchers.get(projectId)
      const savedGlobalSelection = currentWirelessSelection(
        readWirelessSelectionEvents(projectId),
        '*',
      )
      return pendingManualTargets.get(projectId)
        ?? (savedGlobalSelection?.mode === 'selection' ? savedGlobalSelection.studentId : null)
        ?? session?.sequenceState.activeStudentId
        ?? null
    },
  )

  ipcMain.handle(
    'watcher:setActiveStudent',
    (_e, { projectId, studentId }: { projectId: number; studentId: number | null }): number | null => {
      if (studentId !== null) {
        const student = findProjectStudent(db, projectId, studentId)
        if (!student) throw new Error('Student does not belong to this project')
        recordWirelessSelection(projectId, '*', studentId)
        pendingManualTargets.set(projectId, studentId)
        pendingGroupTargets.delete(projectId)
        const session = watchers.get(projectId)
        if (session) {
          setManualStudent(session.sequenceState, studentId)
          for (const state of session.cameraSequenceStates.values()) {
            setManualStudent(state, studentId)
          }
        }
      } else {
        recordWirelessSelection(projectId, '*', null)
        pendingManualTargets.delete(projectId)
        pendingGroupTargets.delete(projectId)
        const session = watchers.get(projectId)
        if (session) {
          clearManualStudent(session.sequenceState)
          for (const state of session.cameraSequenceStates.values()) {
            clearManualStudent(state)
          }
        }
      }

      emitActiveStudentChanged(projectId, studentId, studentId === null ? 'none' : 'manual')
      return studentId
    },
  )

  ipcMain.handle(
    'watcher:setWirelessStudent',
    (_e, input: { projectId?: unknown; cameraId?: unknown; studentId?: unknown }) => {
      if (
        !Number.isInteger(input?.projectId)
        || typeof input.cameraId !== 'string'
        || !/^[A-Za-z0-9_-]{1,64}$/.test(input.cameraId)
        || (input.studentId !== null && !Number.isInteger(input.studentId))
      ) {
        throw new Error('Choose a valid camera and student')
      }
      const projectId = input.projectId as number
      const cameraId = input.cameraId
      const studentId = input.studentId as number | null
      if (studentId !== null && !findProjectStudent(db, projectId, studentId)) {
        throw new Error('Student does not belong to this project')
      }
      const event = recordWirelessSelection(projectId, cameraId, studentId)
      const session = watchers.get(projectId)
      if (session) {
        const cameraState = sequenceStateForCamera(session, cameraId)
        if (studentId === null) clearManualStudent(cameraState)
        else setManualStudent(cameraState, studentId)
      }
      return {
        cameraId,
        studentId,
        mode: event.mode,
        selectedAtMs: event.selectedAtMs,
      }
    },
  )

  ipcMain.handle(
    'watcher:getWirelessSelections',
    (_e, input: { projectId?: unknown; cameraIds?: unknown }) => {
      if (
        !Number.isInteger(input?.projectId)
        || !Array.isArray(input.cameraIds)
        || input.cameraIds.length > 4
        || input.cameraIds.some((cameraId) =>
          typeof cameraId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(cameraId))
      ) {
        throw new Error('Provide a project and its Wireless Spool camera IDs')
      }
      const projectId = input.projectId as number
      const events = readWirelessSelectionEvents(projectId)
      return Object.fromEntries((input.cameraIds as string[]).map((cameraId) => {
        const event = currentWirelessSelection(events, cameraId)
        return [cameraId, {
          studentId: event?.mode === 'selection' ? event.studentId : null,
          mode: event?.mode ?? 'qr',
          selectedAtMs: event?.selectedAtMs ?? null,
        }]
      }))
    },
  )

  ipcMain.handle(
    'watcher:getWirelessAssignmentGrace',
    (_e, input: { projectId?: unknown }) => {
      if (!Number.isInteger(input?.projectId)) throw new Error('Choose a valid project')
      return wirelessAssignmentGraceMs(input.projectId as number)
    },
  )

  ipcMain.handle(
    'watcher:setWirelessAssignmentGrace',
    (_e, input: { projectId?: unknown; graceMs?: unknown }) => {
      if (!Number.isInteger(input?.projectId)) throw new Error('Choose a valid project')
      if (![15_000, 30_000, 45_000, 60_000].includes(input.graceMs as number)) {
        throw new Error('Choose a late-transfer window of 15, 30, 45, or 60 seconds')
      }
      const graceMs = input.graceMs as number
      setSetting(`wireless_assignment_grace_ms:${input.projectId}`, String(graceMs))
      const pendingCameras = new Set(db.select({
        cameraId: wirelessAssignmentQueueTable.cameraId,
      }).from(wirelessAssignmentQueueTable).where(and(
        eq(wirelessAssignmentQueueTable.projectId, input.projectId as number),
        eq(wirelessAssignmentQueueTable.state, 'pending'),
      )).all().map((row) => row.cameraId))
      for (const cameraId of pendingCameras) scheduleWirelessAssignmentResolution(input.projectId as number, cameraId)
      return graceMs
    },
  )

  ipcMain.handle(
    'watcher:getActiveTarget',
    (_e, { projectId }: { projectId: number }) => {
      const session = watchers.get(projectId)
      const savedGlobalSelection = currentWirelessSelection(
        readWirelessSelectionEvents(projectId),
        '*',
      )
      const manualStudentId = pendingManualTargets.get(projectId)
        ?? session?.sequenceState.manualStudentId
        ?? (savedGlobalSelection?.mode === 'selection' ? savedGlobalSelection.studentId : null)
        ?? null
      const qrStudentId = session?.sequenceState.manualStudentId === null
        ? session.sequenceState.activeStudentId
        : null
      if (pendingGroupTargets.has(projectId)) {
        return {
          studentId: null,
          groupId: pendingGroupTargets.get(projectId) ?? null,
          targetType: 'group' as const,
          source: 'manual' as const,
        }
      }
      if (manualStudentId !== null) {
        return {
          studentId: manualStudentId,
          groupId: null,
          targetType: 'student' as const,
          source: 'manual' as const,
        }
      }
      if (qrStudentId !== null && qrStudentId !== undefined) {
        return {
          studentId: qrStudentId,
          groupId: null,
          targetType: 'student' as const,
          source: 'qr' as const,
        }
      }
      return { studentId: null, groupId: null, targetType: 'none' as const, source: 'none' as const }
    },
  )

  ipcMain.handle(
    'watcher:setActiveGroup',
    (_e, { projectId, groupId }: { projectId: number; groupId: number | null }): number | null => {
      if (groupId !== null) {
        const group = db.select().from(groupsTable).where(and(
          eq(groupsTable.id, groupId), eq(groupsTable.projectId, projectId),
        )).get()
        if (!group) throw new Error('Group does not belong to this project')
        recordWirelessSelection(projectId, '*', null)
        pendingGroupTargets.set(projectId, groupId)
        pendingManualTargets.delete(projectId)
        const session = watchers.get(projectId)
        if (session) {
          clearManualStudent(session.sequenceState)
          for (const state of session.cameraSequenceStates.values()) {
            clearManualStudent(state)
          }
        }
      } else {
        recordWirelessSelection(projectId, '*', null)
        pendingGroupTargets.delete(projectId)
      }
      getMainWindow()?.webContents.send('watcher:activeStudentChanged', {
        projectId, studentId: null, groupId, targetType: groupId === null ? 'none' : 'group', source: groupId === null ? 'none' : 'manual',
      })
      return groupId
    },
  )

  ipcMain.handle(
    'watcher:ingestDroppedFiles',
    async (
      event,
      input: {
        capabilityToken?: unknown
        projectId?: unknown
        studentId?: unknown
        filePaths?: unknown
      },
    ): Promise<DroppedCaptureBatchResult> => {
      if (
        typeof input?.capabilityToken !== 'string'
        || dropCapabilityTokens.get(event.sender.id) !== input.capabilityToken
      ) {
        throw new Error('Dropped photo import is only available through the preload capability')
      }
      if (
        !Number.isInteger(input.projectId)
        || !Number.isInteger(input.studentId)
        || !Array.isArray(input.filePaths)
        || input.filePaths.some((filePath) => typeof filePath !== 'string' || !filePath.trim())
      ) {
        throw new Error('A valid project, student, and dropped file paths are required')
      }
      return queueDroppedCaptureBatch(input.projectId, input.studentId, input.filePaths)
    },
  )

  ipcMain.handle(
    'watcher:ingestDroppedGroupFiles',
    async (
      event,
      input: {
        capabilityToken?: unknown
        projectId?: unknown
        groupId?: unknown
        filePaths?: unknown
      },
    ): Promise<DroppedGroupCaptureBatchResult> => {
      if (
        typeof input?.capabilityToken !== 'string'
        || dropCapabilityTokens.get(event.sender.id) !== input.capabilityToken
      ) {
        throw new Error('Dropped photo import is only available through the preload capability')
      }
      if (
        !Number.isInteger(input.projectId)
        || !Number.isInteger(input.groupId)
        || !Array.isArray(input.filePaths)
        || input.filePaths.some((filePath) => typeof filePath !== 'string' || !filePath.trim())
      ) {
        throw new Error('A valid project, class-photo target, and dropped file paths are required')
      }
      return queueDroppedGroupCaptureBatch(input.projectId, input.groupId, input.filePaths)
    },
  )
}

export async function stopProjectWatcher(
  projectId: number,
  options: { drain?: boolean; clearTarget?: boolean } = {},
): Promise<void> {
  await stopWirelessSpoolForProject(projectId)
  const { drain = true, clearTarget = true } = options
  const session = watchers.get(projectId)
  if (!session) {
    if (clearTarget) {
      pendingManualTargets.delete(projectId)
      pendingGroupTargets.delete(projectId)
      emitActiveStudentChanged(projectId, null, 'none')
    }
    return
  }

  // Remove the session before closing chokidar so late filesystem callbacks
  // cannot enqueue new work after the finish operation has begun.
  watchers.delete(projectId)
  if (session.flushTimer) clearTimeout(session.flushTimer)
  session.flushTimer = null
  if (session.watcher) await session.watcher.close()
  for (const cameraId of [...session.wirelessPendingFiles.keys()]) {
    const timer = session.wirelessFlushTimers.get(cameraId)
    if (timer) clearTimeout(timer)
    await flushWirelessCameraBatch(projectId, session, cameraId)
  }
  for (const timer of session.wirelessFlushTimers.values()) clearTimeout(timer)
  session.wirelessFlushTimers.clear()
  await Promise.allSettled([...session.pendingEnqueues])
  if (session.flushTimer) clearTimeout(session.flushTimer)
  session.flushTimer = null
  await scheduleOrderedCaptureDrain(projectId, session)
  const pending = sortCaptureFiles(session.pendingFiles.splice(0))

  if (drain && pending.length > 0) {
    session.processing = session.processing.then(async () => {
      for (const [index, capture] of pending.entries()) {
        setImagePipelineBurstContext(capture.diagnosticId, index + 1, pending.length)
        try {
          await handleNewPhoto(projectId, capture, session)
        } catch (error) {
          console.error(`[Watcher] Could not drain ${capture.filePath} while stopping`, error)
        } finally {
          finishImagePipelineTrace(capture.diagnosticId)
        }
      }
    })
  }
  await session.processing
  await session.persistence
  await Promise.allSettled([...session.pendingPersistences])
  await session.previewScheduler.waitForIdle()

  if (clearTarget) {
    pendingManualTargets.delete(projectId)
    emitActiveStudentChanged(projectId, null, 'none')
  }
}

async function enqueueCapture(
  projectId: number,
  filePath: string,
  diagnosticId?: string,
  options: EnqueueCaptureOptions = {},
): Promise<CaptureProcessingStatus | 'unsupported'> {
  if (desktopRetiring) {
    finishImagePipelineTrace(diagnosticId)
    throw new Error('Cloud sync is disabled because this desktop was retired')
  }
  const session = options.session ?? watchers.get(projectId)
  if (!session || session.seenPaths.has(filePath)) {
    finishImagePipelineTrace(diagnosticId)
    return 'duplicate'
  }

  if (!getCaptureFileRole(filePath)) {
    finishImagePipelineTrace(diagnosticId)
    return 'unsupported'
  }

  try {
    const fileStat = await waitForStableFile(filePath, statFile)
    markImagePipeline(diagnosticId, 'file became stable', `bytes=${fileStat.size}`)
    if (desktopRetiring || (options.session === undefined && watchers.get(projectId) !== session)) {
      finishImagePipelineTrace(diagnosticId)
      throw new Error('Capture session stopped before the file became available')
    }
    const db = getDb()
    if (hasProcessedCaptureSource(db, filePath)) return 'duplicate'
    const sourceCameraId = options.cameraId ?? wirelessCameraIdFromPath(filePath)
    if (hasProcessedQrMarkerSource(db, filePath)) {
      if (sourceCameraId) {
        db.update(qrMarkersTable)
          .set({ cameraId: sourceCameraId, receivedAt: new Date().toISOString() })
          .where(eq(qrMarkersTable.sourcePath, filePath))
          .run()
      }
      return 'duplicate'
    }
    const sourceBuffer = getCaptureFileRole(filePath) === 'JPEG'
      ? await readStableFile(filePath, fileStat.size)
      : undefined
    markImagePipeline(
      diagnosticId,
      'source bytes snapshotted',
      sourceBuffer ? `bytes=${sourceBuffer.length} decoder-input=buffer` : 'decoder-input=managed-source',
    )
    if (!registerCapturePath(session.seenPaths, filePath)) return 'duplicate'
    const cameraId = sourceCameraId
    const sequenceState = sequenceStateForCamera(session, cameraId)
    const captureTime = await wirelessCaptureTimestamp(
      filePath,
      fileStat,
      cameraId,
    )
    const capture: CaptureFile = {
      filePath,
      fileName: basename(filePath),
      capturedAtMs: captureTime.capturedAtMs,
      wirelessExifCapturedAtMs: cameraId ? captureTime.exifCapturedAtMs : undefined,
      wirelessReceivedAtMs: cameraId
        ? options.wirelessReceivedAtMs ?? Date.now()
        : undefined,
      sourceBuffer,
      diagnosticId,
      // Capture the effective target at arrival time. Processing can be
      // delayed by image copies or a burst of filesystem events, and a
      // photographer may select another student or scan another QR during
      // that delay.
      selectedStudentId: options.selectedStudentId !== undefined
        ? options.selectedStudentId
        : sequenceState.manualStudentId ?? sequenceState.activeStudentId,
      assignmentSource: options.assignmentSource ?? snapshotCaptureTarget(sequenceState).source,
      arrivalOrder: options.arrivalOrder ?? (cameraId ? undefined : session.nextArrivalOrder++),
      selectedGroupId: options.selectedGroupId !== undefined
        ? options.selectedGroupId
        : pendingGroupTargets.get(projectId) ?? null,
      strictStudentOwnership: options.strictStudentOwnership,
      cameraId,
    }
    if (options.arrivalOrder !== undefined) {
      session.orderedCaptures.ready(options.arrivalOrder, capture)
      void scheduleOrderedCaptureDrain(projectId, session)
    } else {
      session.pendingFiles.push(capture)
    }
    if (options.processImmediately) {
      const [capture] = session.pendingFiles.splice(0)
      if (!capture) throw new Error('Capture could not be queued')
      const processing = session.processing.then(() => handleNewPhoto(projectId, capture, session))
      session.processing = processing.catch((error) => {
        session.seenPaths.delete(capture.filePath)
        console.error(`[Watcher] Could not process ${capture.filePath}`, error)
      })
      try {
        return await processing
      } finally {
        finishImagePipelineTrace(capture.diagnosticId)
      }
    }
    if (!options.deferFlush) scheduleFlush(projectId)
    return 'imported'
  } catch (error) {
    console.error(`[Watcher] Could not inspect ${filePath}`, error)
    finishImagePipelineTrace(diagnosticId)
    throw error
  }
}

async function scheduleOrderedCaptureDrain(
  projectId: number,
  session: WatchSession,
): Promise<void> {
  session.processing = session.processing.then(async () => {
    await session.orderedCaptures.drain(async (capture) => {
      try {
        await handleNewPhoto(projectId, capture, session)
      } catch (error) {
        session.seenPaths.delete(capture.filePath)
        console.error(
          `[Watcher] Could not process ordered capture ${capture.filePath}; it will be retried`,
          error,
        )
      } finally {
        finishImagePipelineTrace(capture.diagnosticId)
      }
    })
  })
  await session.processing
}

function scheduleFlush(projectId: number): void {
  const session = watchers.get(projectId)
  if (!session) return

  if (session.flushTimer) clearTimeout(session.flushTimer)
  session.flushTimer = setTimeout(() => {
    session.flushTimer = null
    const batch = sortCaptureFiles(session.pendingFiles.splice(0))
    if (batch.length === 0) return

    session.processing = session.processing
      .then(async () => {
        for (const [index, capture] of batch.entries()) {
          setImagePipelineBurstContext(capture.diagnosticId, index + 1, batch.length)
          try {
            await handleNewPhoto(projectId, capture, session)
          } catch (error) {
            // Do not permanently lose a capture because a removable drive,
            // network folder, or image decoder was temporarily unavailable.
            session.seenPaths.delete(capture.filePath)
            console.error(
              `[Watcher] Could not process ${capture.filePath}; it will be retried`,
              error,
            )
          } finally {
            finishImagePipelineTrace(capture.diagnosticId)
          }
        }
      })
      .catch((error) => {
        console.error(`[Watcher] Could not process project ${projectId} capture batch`, error)
      })
  }, FLUSH_DELAY_MS)
}

function sendDroppedProgress(
  projectId: number,
  studentId: number,
  completed: number,
  total: number,
  result: DroppedCaptureFileResult,
): void {
  getMainWindow()?.webContents.send('watcher:dropProgress', {
    projectId,
    studentId,
    completed,
    total,
    result,
  })
}

async function ingestDroppedFiles(
  projectId: number,
  studentId: number,
  filePaths: string[],
): Promise<DroppedCaptureBatchResult> {
  if (desktopRetiring || getSetting('desktop_retired') === '1') {
    throw new Error('Cloud sync is disabled because this desktop was retired')
  }

  const db = getDb()
  const project = db
    .select()
    .from(projectsTable)
    .where(eq(projectsTable.id, projectId))
    .get()
  if (!project) throw new Error(`Project ${projectId} not found`)
  if (project.finishedAt) {
    throw new Error('This project is finished. Reopen it as a new local project before importing photos.')
  }
  const student = findProjectStudent(db, projectId, studentId)
  if (!student) throw new Error('Student does not belong to this project')
  if (!Array.isArray(filePaths)) throw new Error('Dropped files were not provided')

  // This session intentionally has no chokidar watcher. It reuses the same
  // stable-file and handleNewPhoto pipeline without importing the configured
  // watch folder or changing the camera sequence target.
  const session = createWatchSession(null, createSequenceState(), true)
  const results: DroppedCaptureFileResult[] = []
  let imported = 0
  let duplicates = 0
  let skipped = 0
  let errors = 0

  for (const rawPath of filePaths) {
    const filePath = typeof rawPath === 'string' ? rawPath : ''
    const fileName = filePath ? basename(filePath) : 'Unknown file'
    let diagnosticId: string | undefined
    let result: DroppedCaptureFileResult

    if (!filePath) {
      result = { filePath, fileName, status: 'error', reason: 'The dropped file path was empty.' }
    } else if (!getCaptureFileRole(fileName)) {
      result = {
        filePath,
        fileName,
        status: 'unsupported',
        reason: 'Only JPEG (.jpg/.jpeg) and supported RAW files can be imported.',
      }
    } else {
      try {
        diagnosticId = startImagePipelineTrace(filePath)
        const fileStat = await statFile(filePath)
        if (!fileStat.isFile()) {
          throw new Error('The dropped item is not a regular file.')
        }
        const status = await enqueueCapture(projectId, filePath, diagnosticId, {
          session,
          selectedStudentId: studentId,
          assignmentSource: 'manual',
          selectedGroupId: null,
          strictStudentOwnership: true,
          processImmediately: true,
        })
        if (status === 'duplicate') {
          result = {
            filePath,
            fileName,
            status: 'duplicate',
            reason: 'This source file was already imported or discarded.',
          }
        } else if (status === 'unmatched') {
          result = {
            filePath,
            fileName,
            status: 'error',
            reason: 'The capture could not be assigned to the selected student.',
          }
        } else {
          result = { filePath, fileName, status: 'imported' }
        }
      } catch (error) {
        result = {
          filePath,
          fileName,
          status: 'error',
          reason: error instanceof Error ? error.message : String(error),
        }
      } finally {
        finishImagePipelineTrace(diagnosticId)
      }
    }

    results.push(result)
    if (result.status === 'imported') imported++
    else if (result.status === 'duplicate') duplicates++
    else if (result.status === 'unsupported') skipped++
    else errors++
    sendDroppedProgress(projectId, studentId, results.length, filePaths.length, result)
  }

  await session.processing
  await session.persistence
  await Promise.allSettled([...session.pendingPersistences])
  await session.previewScheduler.waitForIdle()
  return {
    projectId,
    studentId,
    total: filePaths.length,
    imported,
    duplicates,
    skipped,
    errors,
    files: results,
  }
}

async function ingestDroppedGroupFiles(
  projectId: number,
  groupId: number,
  filePaths: string[],
): Promise<DroppedGroupCaptureBatchResult> {
  if (desktopRetiring || getSetting('desktop_retired') === '1') {
    throw new Error('Cloud sync is disabled because this desktop was retired')
  }
  const db = getDb()
  const project = db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get()
  if (!project) throw new Error(`Project ${projectId} not found`)
  if (project.finishedAt) {
    throw new Error('This project is finished. Reopen it as a new local project before importing photos.')
  }
  const group = db.select().from(groupsTable).where(and(
    eq(groupsTable.id, groupId),
    eq(groupsTable.projectId, projectId),
  )).get()
  if (!group) throw new Error('Class-photo target does not belong to this project')
  if (!Array.isArray(filePaths)) throw new Error('Dropped files were not provided')

  // Use the same local capture pipeline as a Watch Folder arrival. These files
  // remain on this Mac until the photographer explicitly starts project upload.
  const session = createWatchSession(null, createSequenceState(), true)
  const results: DroppedCaptureFileResult[] = []
  let imported = 0
  let duplicates = 0
  let skipped = 0
  let errors = 0

  for (const rawPath of filePaths) {
    const filePath = typeof rawPath === 'string' ? rawPath : ''
    const fileName = filePath ? basename(filePath) : 'Unknown file'
    let diagnosticId: string | undefined
    let result: DroppedCaptureFileResult
    if (!filePath) {
      result = { filePath, fileName, status: 'error', reason: 'The dropped file path was empty.' }
    } else if (!getCaptureFileRole(fileName)) {
      result = {
        filePath,
        fileName,
        status: 'unsupported',
        reason: 'Only JPEG (.jpg/.jpeg) and supported RAW files can be imported.',
      }
    } else {
      try {
        diagnosticId = startImagePipelineTrace(filePath)
        const fileStat = await statFile(filePath)
        if (!fileStat.isFile()) throw new Error('The dropped item is not a regular file.')
        const status = await enqueueCapture(projectId, filePath, diagnosticId, {
          session,
          selectedStudentId: null,
          assignmentSource: 'manual',
          selectedGroupId: groupId,
          strictStudentOwnership: true,
          processImmediately: true,
        })
        result = status === 'duplicate'
          ? { filePath, fileName, status: 'duplicate', reason: 'This source file was already imported.' }
          : status === 'unsupported'
            ? { filePath, fileName, status: 'unsupported', reason: 'This file type is not supported.' }
            : status === 'unmatched'
              ? { filePath, fileName, status: 'error', reason: 'The photo could not be assigned to this class group.' }
              : { filePath, fileName, status: 'imported' }
      } catch (error) {
        result = {
          filePath,
          fileName,
          status: 'error',
          reason: error instanceof Error ? error.message : String(error),
        }
      } finally {
        finishImagePipelineTrace(diagnosticId)
      }
    }
    results.push(result)
    if (result.status === 'imported') imported++
    else if (result.status === 'duplicate') duplicates++
    else if (result.status === 'unsupported') skipped++
    else errors++
  }

  await session.processing
  await session.persistence
  await Promise.allSettled([...session.pendingPersistences])
  await session.previewScheduler.waitForIdle()
  return { projectId, groupId, total: filePaths.length, imported, duplicates, skipped, errors, files: results }
}

async function handleNewPhoto(
  projectId: number,
  capture: CaptureFile,
  session: WatchSession,
): Promise<CaptureProcessingStatus> {
  const sequenceState = sequenceStateForCapture(session, capture)
  if (desktopRetiring) throw new Error('Cloud sync is disabled because this desktop was retired')
  const db = getDb()
  const project = db
    .select()
    .from(projectsTable)
    .where(eq(projectsTable.id, projectId))
    .get()
  if (!project) throw new Error(`Project ${projectId} not found`)
  const role = getCaptureFileRole(capture.fileName)
  if (
    !role
    || hasProcessedCaptureSource(db, capture.filePath)
    || hasProcessedQrMarkerSource(db, capture.filePath)
  ) return 'duplicate'

  const capturedStudentId = capture.selectedStudentId ?? null
  const assignmentSource = capture.assignmentSource
    ?? (sequenceState.manualStudentId !== null
      ? 'manual'
      : capturedStudentId !== null ? 'qr' : 'none')
  if (capture.cameraId && capture.selectedGroupId == null) {
    return handleWirelessCapture(projectId, capture, session, db)
  }

  // Group targets deliberately bypass student matching/QR sequencing. Both
  // JPEG and RAW files use the same repository pairing key and remain local
  // until the explicit project upload boundary.
  if (capture.selectedGroupId !== null && capture.selectedGroupId !== undefined) {
    const group = db.select().from(groupsTable).where(and(
      eq(groupsTable.id, capture.selectedGroupId), eq(groupsTable.projectId, projectId),
    )).get()
    if (!group) throw new Error('Active capture group no longer exists')
    const classRow = group.classId === null
      ? undefined
      : db.select().from(classesTable).where(eq(classesTable.id, group.classId)).get()
    const destination = project.photoStoragePolicyVersion === 2
      ? getGroupPhotoFolder(
        getPhotosDir(), project, classRow?.className ?? 'Unassigned Class', group.name,
      )
      : join(
        getPhotosDir(), safeFolderName(project.schoolName),
        safeFolderName(classRow?.className ?? 'Unassigned Class'), safeFolderName(group.name),
      )
    mkdirSync(destination, { recursive: true })
    const storedPath = join(destination, formatGroupPhotoName(
      classRow?.className ?? 'Unassigned Class',
      group.name,
      capture.fileName,
      capture.filePath,
    ))
    await copyManagedCaptureFile(capture.filePath, storedPath)
    recordGroupCapture(db, {
      projectId, studentId: null, classId: group.classId, groupId: String(group.id),
      filePath: capture.filePath, storedPath, fileName: capture.fileName,
      capturedAt: new Date(capture.capturedAtMs).toISOString(),
    })
    notifyLiveUploadJobQueued(projectId)
    getMainWindow()?.webContents.send('groupCapture:updated', {
      projectId,
      groupId: group.id,
    })
    return 'imported'
  }

  if (role === 'RAW') {
    return handleNewRaw(projectId, capture, session, db)
  }

  const win = getMainWindow()
  // Older queued records did not carry a source. Treat a target that was
  // manual at processing time as manual for compatibility; new records always
  // use the immutable source captured with the filesystem event.
  const manualStudentId = assignmentSource === 'manual' ? capturedStudentId : null
  const knownStudents = db.select().from(studentsTable).where(eq(studentsTable.projectId, projectId)).all()
  // Preserve the proven v1.0.66 fast path: an explicit roster selection is
  // authoritative, so portraits reach preview and assignment without waiting
  // for full-image QR analysis. QR sequencing remains active only when there
  // is no manual student/person target.
  let qrResult: QrResult | null = null

  // A QR-sequenced target is also authoritative for this capture, but unlike
  // a manual target it may be advanced by a later marker. Keep marker
  // handling separate from manual handling so a normal QR sequence can move
  // from A to B instead of being mistaken for a manual mismatch.
  if (assignmentSource === 'qr') {
    qrResult = await readQrFromImage(capture.filePath, capture.sourceBuffer)
    if (qrResult) {
      if (sequenceState.manualStudentId !== null) {
        await recordUnmatched(
          db,
          win,
          projectId,
          capture,
          `QR marker "${qrResult.studentId}" was not accepted while a student is manually selected`,
        )
        return 'unmatched'
      }
      return handleQrMarker(projectId, capture, session, db, win, qrResult)
    }
  }

  const filenameReference = extractStudentReference(
    capture.fileName,
    knownStudents.map((student) => student.generatedStudentId),
  )
  const queuedPortraitTarget = resolveQueuedPortraitTarget(
    sequenceState,
    capturedStudentId,
    assignmentSource,
  )

  // With no target snapshot, inspect the pixels before trusting a basename.
  // A delayed QR marker can have a Smart Shooter-looking filename; treating
  // that filename as a portrait would silently select the wrong student.
  if (assignmentSource === 'none') {
    qrResult = await readQrFromImage(capture.filePath, capture.sourceBuffer)
    if (qrResult) {
      return handleQrMarker(projectId, capture, session, db, win, qrResult)
    }
  }

  // Smart Shooter's roster ID is the most reliable portrait signal. Resolve
  // it after the explicit QR check above.
  if (assignmentSource === 'none' && queuedPortraitTarget === null && filenameReference) {
    const result = await processWatchedPhoto(projectId, capture.filePath, {
      store: createCaptureStore(db, capture),
      photosDir: getPhotosDir(),
      readQr: async () => null,
      sourceBuffer: capture.sourceBuffer,
      targetStudentId: manualStudentId,
      capturedAt: new Date(capture.capturedAtMs).toISOString(),
      diagnosticId: capture.diagnosticId,
      deferPersistence: true,
      onPreviewReady: (context) => enqueueLocalPreview(
        session.previewScheduler,
        win,
        projectId,
        capture,
        context.student,
        context,
      ),
    })

    if (result.kind === 'unmatched') {
      sendUnmatchedResult(win, projectId, result)
      console.log(`[Watcher] Unmatched ${capture.fileName}: ${result.reason}`)
      return 'unmatched'
    }

    if (result.kind === 'matched-pending') {
      const persistence = enqueueMatchedPhotoPersistence(session, db, win, projectId, capture, result)
      if (session.awaitDurability) await persistence
    }
    return 'imported'
  }

  if (manualStudentId !== null || queuedPortraitTarget !== null) {
    const targetStudentId = manualStudentId ?? queuedPortraitTarget
    const result = await processWatchedPhoto(projectId, capture.filePath, {
      store: createCaptureStore(db, capture),
      photosDir: getPhotosDir(),
      readQr: async () => null,
      sourceBuffer: capture.sourceBuffer,
      targetStudentId,
      capturedAt: new Date(capture.capturedAtMs).toISOString(),
      diagnosticId: capture.diagnosticId,
      deferPersistence: true,
      onPreviewReady: (context) => enqueueLocalPreview(
        session.previewScheduler,
        win,
        projectId,
        capture,
        context.student,
        context,
      ),
    })

    if (result.kind === 'unmatched') {
      sendUnmatchedResult(win, projectId, result)
      console.log(`[Watcher] Unmatched ${capture.fileName}: ${result.reason}`)
      return 'unmatched'
    }

    if (result.kind === 'matched-pending') {
      const persistence = enqueueMatchedPhotoPersistence(session, db, win, projectId, capture, result)
      if (session.awaitDurability) await persistence
    }
    return 'imported'
  }

  // A QR marker can select the next student only when no target was active
  // when this filesystem event arrived.
  qrResult = qrResult ?? await readQrFromImage(capture.filePath, capture.sourceBuffer)
  if (qrResult) {
    return handleQrMarker(projectId, capture, session, db, win, qrResult)
  }

  // Once a QR marker is active, its sequence owns every following portrait.
  // Filename matching remains available only for older Smart Shooter setups
  // that do not use marker images.
  if (assignmentSource === 'none' && queuedPortraitTarget === null) {
    if (looksLikeSmartShooterName(capture.fileName)) {
      const result = await processWatchedPhoto(projectId, capture.filePath, {
        store: createCaptureStore(db, capture),
        photosDir: getPhotosDir(),
        readQr: async () => null,
        sourceBuffer: capture.sourceBuffer,
        capturedAt: new Date(capture.capturedAtMs).toISOString(),
        diagnosticId: capture.diagnosticId,
        deferPersistence: true,
        onPreviewReady: (context) => enqueueLocalPreview(
          session.previewScheduler,
          win,
          projectId,
          capture,
          context.student,
          context,
        ),
      })

      if (result.kind === 'unmatched') {
        sendUnmatchedResult(win, projectId, result)
        console.log(`[Watcher] Unmatched ${capture.fileName}: ${result.reason}`)
        return 'unmatched'
      }

      if (result.kind === 'matched-pending') {
        const persistence = enqueueMatchedPhotoPersistence(session, db, win, projectId, capture, result)
        if (session.awaitDurability) await persistence
      }
      return 'imported'
    }
  }

  // No target was active at arrival and no filename/QR identity was found.
  // Never consult the mutable sequence state here: a later QR/manual event
  // must not claim an older ambiguous file.
  await recordUnmatched(db, win, projectId, capture, 'Capture had no identity at filesystem arrival')
  return 'unmatched'
}

async function copyToProjectFolder(
  sourcePath: string,
  fileName: string,
  destinationDir: string,
): Promise<string> {
  await mkdir(destinationDir, { recursive: true })
  let destinationPath = join(destinationDir, fileName)
  if (resolve(sourcePath) !== resolve(destinationPath) && existsSync(destinationPath)) {
    const parsed = parse(fileName)
    let suffix = 2
    do {
      destinationPath = join(destinationDir, `${parsed.name}-${suffix}${parsed.ext}`)
      suffix++
    } while (existsSync(destinationPath))
  }
  if (resolve(sourcePath) !== resolve(destinationPath)) {
    await copyFile(sourcePath, destinationPath, constants.COPYFILE_EXCL)
  }
  return destinationPath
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

async function persistQrMarker(
  db: ReturnType<typeof getDb>,
  projectId: number,
  student: typeof studentsTable.$inferSelect,
  capture: CaptureFile,
  cameraId?: string,
): Promise<typeof qrMarkersTable.$inferSelect> {
  const project = db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get()
  const classRow = db.select().from(classesTable).where(eq(classesTable.id, student.classId)).get()
  if (!project) throw new Error(`Project ${projectId} not found`)

  const markerDir = join(
    project.photoStoragePolicyVersion === 2
      ? getPersonPhotoFolder(
        getPhotosDir(), project, classRow?.className ?? 'Unassigned Class', student,
      )
      : join(
        getPhotosDir(),
        safeFolderName(project.schoolName),
        safeFolderName(classRow?.className ?? 'Unassigned Class'),
        safeFolderName(formatStudentFolderName(
          student.firstName,
          student.lastName,
          student.generatedStudentId,
        )),
      ),
    'QR Markers',
  )
  const storedPath = await copyToProjectFolder(capture.filePath, capture.fileName, markerDir)
  const result = recordQrMarker(db, {
    projectId,
    studentId: student.id,
    filePath: storedPath,
    fileName: capture.fileName,
    sourcePath: capture.filePath,
    capturedAt: new Date(capture.capturedAtMs).toISOString(),
    cameraId,
    receivedAt: new Date().toISOString(),
  })
  return result.marker
}

async function handleNewRaw(
  projectId: number,
  capture: CaptureFile,
  session: WatchSession,
  db: ReturnType<typeof getDb>,
): Promise<CaptureProcessingStatus> {
  const sequenceState = sequenceStateForCapture(session, capture)
  const project = db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get()
  if (!project) throw new Error(`Project ${projectId} not found`)

  const knownStudents = db.select().from(studentsTable).where(eq(studentsTable.projectId, projectId)).all()
  const filenameReference = extractStudentReference(
    capture.fileName,
    knownStudents.map((student) => student.generatedStudentId),
  )
  const filenameStudent = findStudentByFilename(db, projectId, capture.fileName)
  const capturedStudentId = capture.selectedStudentId ?? null
  const assignmentSource = capture.assignmentSource
    ?? (sequenceState.manualStudentId !== null
      ? 'manual'
      : capturedStudentId !== null ? 'qr' : 'none')
  const manualStudentId = assignmentSource === 'manual' ? capturedStudentId : null
  const capturedTargetStudent = capturedStudentId === null
    ? undefined
    : findProjectStudent(db, projectId, capturedStudentId)
  const pairingStudent = assignmentSource !== 'none'
    ? capturedTargetStudent
    : filenameStudent
  markImagePipeline(
    capture.diagnosticId,
    'student lookup complete',
    `reference=${filenameReference ?? 'none'} pairingStudent=${pairingStudent?.id ?? 'none'} file=${capture.fileName}`,
  )
  markImagePipeline(
    capture.diagnosticId,
    'student assigned',
    `student=provisional file=${capture.fileName}`,
  )

  const task = session.persistence.then(async () => {
    await session.previewScheduler.waitForIdle()
    const capturedAt = new Date(capture.capturedAtMs).toISOString()
    const pairAssignment = project.photoStoragePolicyVersion === 2 && findCapturePairAssignment(db, {
      projectId,
      studentId: pairingStudent?.id ?? null,
      groupId: null,
      fileName: capture.fileName,
      capturedAt,
      strictStudentOwnership: capture.strictStudentOwnership,
    })
    const resolvedStudent = pairAssignment
      ? pairAssignment.studentId === null ? undefined : findProjectStudent(db, projectId, pairAssignment.studentId)
      : pairingStudent
    const resolvedClass = pairAssignment && pairAssignment.classId
      ? db.select().from(classesTable).where(eq(classesTable.id, pairAssignment.classId)).get()
      : resolvedStudent
        ? db.select().from(classesTable).where(eq(classesTable.id, resolvedStudent.classId)).get()
        : undefined
    const destinationDir = project.photoStoragePolicyVersion === 2
      ? resolvedStudent
        ? getPersonPhotoFolder(
          getPhotosDir(), project, resolvedClass?.className ?? 'Unassigned Class', resolvedStudent,
        )
        : getUnassignedPhotoFolder(getPhotosDir(), project)
      : getProjectStorage(projectId, project).rawOriginals
    const rawFileName = project.photoStoragePolicyVersion === 2 && resolvedStudent
      ? formatUnifiedStudentPhotoName(
        resolvedStudent.firstName,
        resolvedStudent.lastName,
        resolvedStudent.generatedStudentId,
        capture.fileName,
      )
      : capture.fileName
    const outputFileName = nextAvailableFileName([destinationDir], rawFileName)
    markImagePipeline(
      capture.diagnosticId,
      'file move started',
      `destination=${destinationDir} mode=async-copy`,
    )
    const storedPath = await copyToProjectFolder(
      capture.filePath,
      outputFileName,
      destinationDir,
    )
    markImagePipeline(
      capture.diagnosticId,
      'file move complete',
      `storedPath=${storedPath} legacyPath=none mode=async-copy`,
    )
    const boundary = await persistRawAtMarkerBoundary({
      hasMarkerMate: () => hasQrMarkerMate(projectId, capture),
      discardCopiedFile: async () => {
        await unlink(storedPath).catch(() => {})
        setSetting(`discarded_capture_source:${capture.filePath}`, '1')
      },
      persistSynchronously: () => recordRawCapture(db, {
        projectId,
        studentId: project.photoStoragePolicyVersion === 2 ? (resolvedStudent?.id ?? null) : null,
        classId: project.photoStoragePolicyVersion === 2
          ? (resolvedClass?.id ?? resolvedStudent?.classId ?? null)
          : null,
        groupId: project.photoStoragePolicyVersion === 2 ? null : undefined,
        pairingStudentId: pairingStudent?.id ?? null,
        filePath: capture.filePath,
        storedPath,
        fileName: capture.fileName,
        capturedAt,
        strictStudentOwnership: capture.strictStudentOwnership,
      }),
    })
    if (boundary.kind === 'discarded-marker-mate') {
      console.log(`[Watcher] RAW QR marker mate discarded after copy ${capture.fileName}`)
      return
    }
    markImagePipeline(capture.diagnosticId, 'RAW pairing complete', `capture=${capture.fileName}`)
    markImagePipeline(capture.diagnosticId, 'database write started', `capture=${capture.fileName}`)
    const result = boundary.value

    if (result.kind === 'duplicate') return
    if (project.photoStoragePolicyVersion === 2 && result.kind === 'created') {
      void generateLivePreview(storedPath, {
        previewKey: `gallery-capture-${result.captureId}`,
        cacheDir: getLivePreviewCacheDir(app.getPath('home')),
      }).catch(() => {})
    }
    notifyLiveUploadJobQueued(projectId)
    markImagePipeline(capture.diagnosticId, 'database write complete', `capture=${result.captureId}`)
    const savedCapture = db
      .select()
      .from(capturesTable)
      .where(eq(capturesTable.id, result.captureId))
      .get()
    getMainWindow()?.webContents.send('capture:updated', {
      projectId,
      captureId: result.captureId,
      studentId: savedCapture?.studentId ?? null,
    })
    markImagePipeline(capture.diagnosticId, 'IPC event sent', 'RAW capture update')
    console.log(
      `[Watcher] RAW ${result.kind === 'paired' ? 'paired' : 'stored'} ${capture.fileName}`
        + ` for project ${projectId}`,
    )
  })
  const handledTask = task.catch((error) => {
    session.seenPaths.delete(capture.filePath)
    console.error(`[Watcher] Could not persist RAW ${capture.filePath}; it will be retried`, error)
  })
  session.persistence = handledTask
  session.pendingPersistences.add(handledTask)
  void handledTask.finally(() => session.pendingPersistences.delete(handledTask)).catch(() => {})
  if (session.awaitDurability) await task
  return 'imported'
}

async function finishMatchedPhoto(
  db: ReturnType<typeof getDb>,
  win: BrowserWindow | null,
  photo: typeof photosTable.$inferSelect,
  student: typeof studentsTable.$inferSelect,
  diagnosticId?: string,
  previewThumbnailData?: string | null,
  options: { skipPreviewGeneration?: boolean } = {},
): Promise<void> {
  console.log(`[Watcher] Matched ${photo.fileName} → ${student.firstName} ${student.lastName}`)
  // The fast path normally generated this artifact from the untouched source
  // before the managed copy and database work. Recovery paths also generate a
  // reduced artifact rather than sending the managed original to the renderer.
  let previewUrl = previewThumbnailData?.startsWith('mc-preview://')
    ? previewThumbnailData
    : undefined
  if (
    !options.skipPreviewGeneration
    && !previewUrl
    && (previewThumbnailData === undefined || previewThumbnailData === null)
  ) {
    const previewPath = await generateLivePreview(photo.filePath, {
      previewKey: diagnosticId ?? `persisted-photo-${photo.id}`,
      cacheDir: getLivePreviewCacheDir(app.getPath('home')),
    })
    previewUrl = previewPath
      ? createLocalPreviewUrl(previewPath, diagnosticId ?? `persisted-photo-${photo.id}`)
      : undefined
  }
  const thumbnailData = previewUrl ? null : previewThumbnailData
  const capture = db
    .select()
    .from(capturesTable)
    .where(eq(capturesTable.legacyPhotoId, photo.id))
    .get()
  const photoForEvent: Photo = {
    id: photo.id,
    projectId: photo.projectId,
    studentId: photo.studentId,
    filePath: photo.filePath,
    fileName: photo.fileName,
    capturedAt: photo.capturedAt,
    isMatched: true,
    thumbnailData: thumbnailData ?? null,
    createdAt: photo.createdAt,
    previewKey: diagnosticId,
    previewUrl,
  }

  win?.webContents.send('photo:matched', {
    photo: photoForEvent,
    student: toStudentEvent(db, student),
    captureId: capture?.id,
    previewKey: diagnosticId,
  })
  markImagePipeline(diagnosticId, 'IPC event sent', 'persisted local capture')
  if (capture) {
    win?.webContents.send('capture:updated', {
      projectId: photo.projectId,
      captureId: capture.id,
      studentId: photo.studentId,
    })
  }

}

async function recordUnmatched(
  db: ReturnType<typeof getDb>,
  win: BrowserWindow | null,
  projectId: number,
  capture: CaptureFile,
  reason: string,
  wireless?: {
    cameraId: string
    capturedAtMs: number | null
    receivedAtMs: number
    initialState: 'pending' | 'uncertain'
  },
): Promise<typeof photosTable.$inferSelect> {
  markImagePipeline(capture.diagnosticId, 'database write started', `file=${capture.fileName}`)
  const createdAt = new Date().toISOString()
  const project = db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get()
  if (!project) throw new Error(`Project ${projectId} not found`)
  let storedPath = capture.filePath
  let storedFileName = capture.fileName
  if (project.photoStoragePolicyVersion === 2) {
    const destinationDir = getUnassignedPhotoFolder(getPhotosDir(), project)
    storedFileName = nextAvailableFileName([destinationDir], capture.fileName)
    storedPath = await copyToProjectFolder(capture.filePath, storedFileName, destinationDir)
  }
  const photo = db.insert(photosTable)
    .values({
      projectId,
      studentId: null,
      filePath: storedPath,
      fileName: storedFileName,
      capturedAt: new Date(capture.capturedAtMs).toISOString(),
      isMatched: false,
      createdAt,
    })
    .returning()
    .get()
  mirrorPhotoAsCapture(db, photo, capture.filePath)
  if (wireless) {
    db.insert(wirelessAssignmentQueueTable).values({
      projectId,
      cameraId: wireless.cameraId,
      photoId: photo.id,
      sourcePath: capture.filePath,
      fileName: capture.fileName,
      capturedAtMs: wireless.capturedAtMs,
      receivedAtMs: wireless.receivedAtMs,
      state: wireless.initialState,
      reason,
      assignedStudentId: null,
      createdAt,
      updatedAt: createdAt,
    }).run()
    insertWirelessAssignmentEvent(db, {
      projectId,
      cameraId: wireless.cameraId,
      photoId: photo.id,
      fileName: capture.fileName,
      eventType: wireless.initialState === 'pending' ? 'hold' : 'uncertain',
      details: reason,
      eventAt: createdAt,
    })
  }
  markImagePipeline(capture.diagnosticId, 'database write complete', `photo=${photo.id}`)

  win?.webContents.send('photo:unmatched', {
    projectId,
    photoId: photo.id,
    filePath: storedPath,
    fileName: storedFileName,
    reason,
  })
  markImagePipeline(capture.diagnosticId, 'IPC event sent', 'unmatched local capture')
  if (wireless?.initialState === 'pending') {
    scheduleWirelessAssignmentResolution(projectId, wireless.cameraId)
  }
  return photo
}
