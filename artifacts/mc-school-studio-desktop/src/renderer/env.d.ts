/// <reference types="vite/client" />

import type {
  Project,
  Class,
  Student,
  Photo,
  PhotoMatchedEvent,
  PhotoMarkerEvent,
  PhotoUnmatchedEvent,
  PhotoDeletedEvent,
  PhotoReassignedEvent,
  ImportResult,
  UploadStatus,
  UploadStatusChangedEvent,
  ProjectUploadStatusRow,
  CaptureReview,
  StudentCaptureReview,
  CaptureCompletenessSummary,
  CaptureUpdatedEvent,
  ActiveCaptureTargetEvent,
  WirelessSelectionChangedEvent,
  CaptureExportMode,
  CaptureExportLayout,
  CaptureExportResult,
  CaptureFileUploadStatusChangedEvent,
  CaptureFraming,
  ProjectSyncProgressEvent,
  CreateStudentResult,
  CreateClassResult,
  RenameClassResult,
  MoveStudentResult,
  StudentGroup,
  GroupCaptureReview,
  DroppedCaptureBatchResult,
  DroppedGroupCaptureBatchResult,
  DroppedCaptureProgressEvent,
  BatchQrImportBatch,
  BatchQrImportBatchSummary,
  BatchQrImportCommitResult,
  BatchQrImportProgressEvent,
} from '../shared/types'

interface UploadConfig {
  apiUrl: string | null
  connectionToken: string | null
}

interface UploadResult {
  ok: boolean
  error?: string
}

interface AuthMember {
  email: string
  role: 'owner' | 'admin' | 'assistant' | 'photographer'
}

interface AuthSession {
  signedIn: boolean
  member?: AuthMember
  error?: string
  offline?: boolean
}

interface UpdateState {
  status: 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error' | 'unsupported'
  version?: string
  percent?: number
  message?: string
}

interface WirelessSpoolStatus {
  running: boolean
  projectId: number | null
  address: string | null
  port: number
  passivePortRange: string
  startedAt: string | null
  cameras: Array<{
    id: string
    label: string
    username: string
    connected: boolean
    lastSeenAt: string | null
    lastFileName: string | null
    lastFileAt: string | null
    receivedCount: number
    errorCount: number
  }>
  credentials: Array<{ id: string; label: string; username: string; password: string }>
  error: string | null
}

interface CloudProject {
  id: number
  schoolName: string
  photoDate: string | null
  address: string | null
  contactName: string | null
  classCount: number
  studentCount: number
  updatedAt: string
}

interface CloudProjectListResult {
  ok: boolean
  projects?: CloudProject[]
  error?: string
}

interface CloudProjectPullResult {
  ok: boolean
  classesImported?: number
  studentsImported?: number
  error?: string
}

interface ElectronAPI {
  invoke(channel: 'projects:list'): Promise<Project[]>
  invoke(channel: 'projects:setArchived', args: { projectId: number; archived: boolean }): Promise<void>
  invoke(channel: 'projects:deleteLocalFiles', args: { projectId: number; confirmed: true }): Promise<void>
  invoke(channel: 'projects:get', args: { projectId: number }): Promise<Project | null>
  invoke(channel: 'projects:import', args: { filePath: string }): Promise<ImportResult>
  invoke(channel: 'batchQrImport:list', args: { projectId: number }): Promise<BatchQrImportBatchSummary[]>
  invoke(channel: 'batchQrImport:get', args: { projectId: number; batchId: string }): Promise<BatchQrImportBatch>
  invoke(channel: 'batchQrImport:scan', args: { projectId: number }): Promise<{ batchId: string } | null>
  invoke(channel: 'batchQrImport:commit', args: { projectId: number; batchId: string }): Promise<BatchQrImportCommitResult>
  invoke(channel: 'projects:setWatchFolder', args: { projectId: number; folderPath: string }): Promise<void>
  invoke(channel: 'projects:previewFolderMigration', args: { projectId: number }): Promise<import('@shared/types').FolderMigrationPreview>
  invoke(channel: 'projects:migrateFolderMigration', args: { projectId: number; confirmed: true }): Promise<import('@shared/types').FolderMigrationResult>
  invoke(channel: 'classes:list', args: { projectId: number }): Promise<Class[]>
  invoke(channel: 'classes:create', args: { projectId: number; className: string }): Promise<CreateClassResult>
  invoke(channel: 'classes:rename', args: { projectId: number; classId: number; className: string }): Promise<RenameClassResult>
  invoke(channel: 'students:list', args: { projectId: number; classId?: number }): Promise<Student[]>
  invoke(channel: 'students:create', args: {
    projectId: number
    classId: number
    firstName: string
    lastName: string
    generatedStudentId?: string
    email?: string
  }): Promise<CreateStudentResult>
  invoke(channel: 'students:ensureQr', args: {
    projectId: number
    studentId: number
  }): Promise<Student>
  invoke(channel: 'students:move', args: {
    projectId: number
    studentId: number
    classId: number
  }): Promise<MoveStudentResult>
  invoke(channel: 'students:moveMany', args: {
    projectId: number
    studentIds: number[]
    classId: number
  }): Promise<MoveStudentResult[]>
  invoke(channel: 'students:rename', args: {
    projectId: number
    studentId: number
    firstName: string
    lastName: string
  }): Promise<{ student: Student; cloudSynced: boolean; syncError?: string }>
  invoke(channel: 'groups:list', args: { projectId: number; classId?: number }): Promise<StudentGroup[]>
  invoke(channel: 'groups:create', args: { projectId: number; classId?: number | null; name: string; memberStudentIds?: number[] }): Promise<StudentGroup>
  invoke(channel: 'groups:update', args: { projectId: number; groupId: number; name?: string; memberStudentIds?: number[] }): Promise<StudentGroup>
  invoke(channel: 'groups:delete', args: { projectId: number; groupId: number }): Promise<void>
  invoke(channel: 'groupCaptures:list', args: { projectId: number; groupId: number }): Promise<GroupCaptureReview[]>
  invoke(channel: 'groupCaptures:summary', args: { projectId: number }): Promise<number>
  invoke(channel: 'groupCaptures:updateReview', args: { captureId: number; rating: number }): Promise<GroupCaptureReview | null>
  invoke(channel: 'groupCaptures:move', args: { projectId: number; captureId: number; groupId: number }): Promise<{ captureId: number; fromGroupId: number; toGroupId: number; classId: number }>
  invoke(channel: 'groupCaptures:moveMany', args: { projectId: number; captureIds: number[]; groupId: number }): Promise<{ captureIds: number[]; fromGroupId: number; toGroupId: number; classId: number }>
  invoke(channel: 'photos:list', args: { studentId: number }): Promise<Photo[]>
  invoke(channel: 'captures:list', args: { studentId: number }): Promise<StudentCaptureReview>
  invoke(channel: 'captures:summary', args: { projectId: number }): Promise<CaptureCompletenessSummary>
  invoke(channel: 'captures:reviewSummary', args: { projectId: number }): Promise<{
    unratedPortraits: number
    unratedGroups: number
  }>
  invoke(channel: 'captures:reviewStatus', args: { projectId: number }): Promise<import('../shared/types').CaptureReviewStatus>
  invoke(channel: 'captures:updateReview', args: {
    captureId: number
    favorite?: boolean
    rejected?: boolean
    selected?: boolean
    rating?: number
    colorLabel?: import('../shared/types').CaptureColorLabel
  }): Promise<CaptureReview | null>
  invoke(channel: 'captures:updateFraming', args: {
    captureId: number
    framing: Omit<CaptureFraming, 'pending'>
  }): Promise<CaptureReview | null>
  invoke(channel: 'photos:getThumbnail', args: { filePath: string }): Promise<string | null>
  invoke(channel: 'photos:reassign', args: { photoId: number; studentId: number }): Promise<void>
  invoke(channel: 'photos:moveToGroup', args: { photoId: number; groupId: number }): Promise<void>
  invoke(channel: 'photos:rename', args: { photoId: number; name: string }): Promise<{ fileName: string }>
  invoke(channel: 'photos:delete', args: { photoId: number }): Promise<void>
  invoke(channel: 'photos:unmatched', args: { projectId: number }): Promise<Photo[]>
  invoke(channel: 'photos:openInSystem', args: { filePath: string }): Promise<void>
  invoke(channel: 'watcher:start', args: { projectId: number }): Promise<void>
  invoke(channel: 'watcher:stop', args: { projectId: number }): Promise<void>
  invoke(channel: 'watcher:isRunning', args: { projectId: number }): Promise<boolean>
  invoke(channel: 'watcher:getActiveStudent', args: { projectId: number }): Promise<number | null>
  invoke(channel: 'watcher:setActiveStudent', args: { projectId: number; studentId: number | null }): Promise<number | null>
  invoke(channel: 'watcher:getActiveTarget', args: { projectId: number }): Promise<{ studentId: number | null; groupId: number | null; targetType: 'student' | 'group' | 'none'; source: 'manual' | 'qr' | 'none' }>
  invoke(channel: 'watcher:setActiveGroup', args: { projectId: number; groupId: number | null }): Promise<number | null>
  invoke(channel: 'watcher:setWirelessStudent', args: { projectId: number; cameraId: string; studentId: number | null }): Promise<{ cameraId: string; studentId: number | null; mode: 'selection' | 'qr'; selectedAtMs: number }>
  invoke(channel: 'watcher:getWirelessSelections', args: { projectId: number; cameraIds: string[] }): Promise<Record<string, { studentId: number | null; mode: 'selection' | 'qr'; selectedAtMs: number | null }>>
  invoke(channel: 'watcher:getWirelessAssignmentGrace', args: { projectId: number }): Promise<number>
  invoke(channel: 'watcher:setWirelessAssignmentGrace', args: { projectId: number; graceMs: number }): Promise<number>
  invoke(channel: 'wirelessSpool:listAddresses'): Promise<Array<{ name: string; address: string }>>
  invoke(channel: 'wirelessSpool:getStatus'): Promise<WirelessSpoolStatus>
  invoke(channel: 'wirelessSpool:start', args: {
    projectId: number
    address: string
    cameras: Array<{ label: string }>
  }): Promise<WirelessSpoolStatus>
  invoke(channel: 'wirelessSpool:stop'): Promise<WirelessSpoolStatus>
  ingestDroppedFiles(
    projectId: number,
    studentId: number,
    files: File[],
  ): Promise<DroppedCaptureBatchResult>
  ingestDroppedGroupFiles(
    projectId: number,
    groupId: number,
    files: File[],
  ): Promise<DroppedGroupCaptureBatchResult>
  invoke(channel: 'dialog:openFile', args?: { filters?: Array<{ name: string; extensions: string[] }> }): Promise<string | null>
  invoke(channel: 'dialog:openFolder'): Promise<string | null>
  invoke(channel: 'app:openFile', args: { filePath: string }): Promise<void>
  invoke(channel: 'app:getPhotosDir'): Promise<string>
  invoke(channel: 'app:getSpoolDir'): Promise<string>
  invoke(channel: 'app:getVersion'): Promise<string>
  invoke(channel: 'app:setPhotosDir', args: { dir: string }): Promise<string>
  invoke(channel: 'photos:getPreview', args: { filePath: string; previewKey: string }): Promise<string | null>
  // Cloud upload
  invoke(channel: 'upload:testConnection'): Promise<UploadResult>
  invoke(channel: 'auth:getSession'): Promise<AuthSession>
  invoke(channel: 'auth:refresh'): Promise<AuthSession>
  invoke(channel: 'auth:signIn'): Promise<AuthSession>
  invoke(channel: 'auth:signOut'): Promise<{ ok: boolean }>
  invoke(channel: 'upload:retry', args: { photoId: number }): Promise<UploadResult>
  invoke(channel: 'upload:retryFile', args: { fileId: number }): Promise<UploadResult>
  invoke(channel: 'upload:retryGroupFile', args: { fileId: number }): Promise<UploadResult>
  invoke(channel: 'upload:getProjectStatus', args: { projectId: number }): Promise<ProjectUploadStatusRow[]>
  invoke(channel: 'upload:getGlobalErrorCount'): Promise<number>
  invoke(channel: 'upload:getLiveState', args: { projectId: number }): Promise<import('../shared/types').LiveUploadState>
  invoke(channel: 'upload:getQueue', args: { projectId: number }): Promise<import('../shared/types').LiveUploadQueueItem[]>
  invoke(channel: 'upload:deleteUnmatched', args: { projectId: number; key: string }): Promise<{ deleted: boolean }>
  invoke(channel: 'upload:setLiveEnabled', args: { projectId: number; enabled: boolean }): Promise<import('../shared/types').LiveUploadState>
  invoke(channel: 'upload:runNow', args: { projectId: number }): Promise<import('../shared/types').LiveUploadState>
  invoke(channel: 'upload:retryProjectFailed', args: { projectId: number }): Promise<import('../shared/types').LiveUploadState>
  invoke(channel: 'project:uploadAndFinish', args: { projectId: number } & import('../shared/types').ProjectFinishOptions): Promise<import('../shared/types').ProjectSyncResult>
  invoke(channel: 'captures:export', args: {
    projectId: number
    destinationDir: string
    mode: CaptureExportMode
    layout?: CaptureExportLayout
  }): Promise<CaptureExportResult>
  invoke(channel: 'pixieset:export', args: {
    projectId: number
    destinationDir: string
  }): Promise<{
    ok: boolean
    outputDir?: string
    csvPath?: string
    reportPath?: string
    collectionsCreated?: number
    portraitPhotosCopied?: number
    groupPhotosCopied?: number
    excluded?: Array<{ studentId: number; generatedStudentId: string; studentName: string; reason: string }>
    preflight?: {
      totalStudents: number
      readyStudents: number
      missingEmail: number
      invalidEmail: number
      missingGuardianFirstName: number
      missingRatedPhotos: number
      issues: Array<{ studentId: number; generatedStudentId: string; studentName: string; reason: string }>
    }
    error?: string
  }>
  // Desktop updates
  invoke(channel: 'update:getState'): Promise<UpdateState>
  invoke(channel: 'update:check'): Promise<UpdateState>
  invoke(channel: 'update:install'): Promise<UpdateState>
  // Cloud project sync
  invoke(channel: 'cloud:listProjects'): Promise<CloudProjectListResult>
  invoke(channel: 'cloud:pullProject', args: { cloudProjectId: number }): Promise<CloudProjectPullResult>
  invoke(channel: 'connection:getDiagnostics'): Promise<import('../shared/types').CloudConnectionDiagnosticsReport>
  invoke(channel: 'connection:networkHint', args: { online: boolean }): Promise<{ ok: boolean }>
  invoke(channel: 'imagePipeline:rendererStage', args: import('../shared/types').ImagePipelineRendererStage): Promise<{ ok: boolean }>
  on(channel: 'photo:matched', listener: (data: PhotoMatchedEvent) => void): () => void
  on(channel: 'photo:marker', listener: (data: PhotoMarkerEvent) => void): () => void
  on(channel: 'photo:unmatched', listener: (data: PhotoUnmatchedEvent) => void): () => void
  on(channel: 'photo:deleted', listener: (data: PhotoDeletedEvent) => void): () => void
  on(channel: 'photo:reassigned', listener: (data: PhotoReassignedEvent) => void): () => void
  on(channel: 'upload:statusChanged', listener: (data: UploadStatusChangedEvent) => void): () => void
  on(channel: 'upload:liveStateChanged', listener: (data: import('../shared/types').LiveUploadState) => void): () => void
  on(channel: 'update:status', listener: (data: UpdateState) => void): () => void
  on(channel: 'auth:retired', listener: (session: AuthSession) => void): () => void
  on(channel: 'auth:sessionInvalidated', listener: (session: AuthSession) => void): () => void
  on(channel: 'capture:updated', listener: (event: CaptureUpdatedEvent) => void): () => void
  on(channel: 'groupCapture:updated', listener: (event: { projectId: number; groupId: number }) => void): () => void
  on(channel: 'watcher:activeStudentChanged', listener: (event: ActiveCaptureTargetEvent) => void): () => void
  on(channel: 'wirelessSelection:changed', listener: (event: WirelessSelectionChangedEvent) => void): () => void
  on(channel: 'watcher:dropProgress', listener: (event: DroppedCaptureProgressEvent) => void): () => void
  on(channel: 'capture:fileUploadStatusChanged', listener: (event: CaptureFileUploadStatusChangedEvent) => void): () => void
  on(channel: 'project:syncProgress', listener: (event: ProjectSyncProgressEvent) => void): () => void
  on(channel: 'wirelessSpool:status', listener: (status: WirelessSpoolStatus) => void): () => void
  on(channel: 'batchQrImport:progress', listener: (event: BatchQrImportProgressEvent) => void): () => void
}

declare global {
  interface Window {
    api: ElectronAPI
  }
}
