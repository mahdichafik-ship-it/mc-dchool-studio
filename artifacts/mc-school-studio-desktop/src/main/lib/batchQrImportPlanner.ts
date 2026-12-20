import type { QrResult } from './qrReader'

export interface BatchQrImportStudent {
  id: number
  generatedStudentId: string
  firstName: string
  lastName: string
  className: string
}

export interface BatchQrImportProject {
  schoolName: string
}

export interface BatchQrImportCandidate {
  fileOrder: number
  fileName: string
  filePath: string
  fileRole: 'JPEG' | 'RAW'
  capturedAtMs: number | null
  timeSource: 'exif' | 'filename' | 'missing'
  cameraLabel: string | null
  contentHash: string
  duplicate?: boolean
  qrResult?: QrResult | null
  possibleQrSlate?: boolean
}

export interface BatchQrImportPlanItem {
  candidate: BatchQrImportCandidate
  sequenceId: string | null
  status: 'ready' | 'needs_review' | 'qr_slate' | 'duplicate'
  qrStatus: 'verified' | 'unscoped' | 'unknown' | 'unreadable' | 'none'
  studentId: number | null
  detectedStudentId: number | null
  isQrSlate: boolean
  reason: string | null
}

export interface BatchQrImportArchiveCandidate {
  isQrSlate: boolean
  status: string
  manualOverride: boolean
  qrStatus: string
}

export function isConfirmedQrSlateForArchive(
  item: BatchQrImportArchiveCandidate,
): boolean {
  return item.isQrSlate
    && (item.status === 'qr_slate'
      || (item.status === 'failed' && (item.manualOverride || item.qrStatus === 'verified')))
}

interface ActiveSequence {
  id: string
  studentId: number | null
  verified: boolean
  reason: string | null
}

function normalized(value: string | undefined | null): string {
  return (value ?? '').normalize('NFKC').trim().toLocaleLowerCase()
}

function naturalNameOrder(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
}

function baseName(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, '').normalize('NFKC').toLocaleLowerCase()
}

function cameraKey(cameraLabel: string | null): string {
  return cameraLabel?.trim() || 'single-camera-source'
}

function orderCameraCandidates(
  candidates: BatchQrImportCandidate[],
): BatchQrImportCandidate[] {
  const allHaveExif = candidates.every((item) =>
    item.timeSource === 'exif' && Number.isFinite(item.capturedAtMs),
  )
  return [...candidates].sort((a, b) => {
    if (baseName(a.fileName) === baseName(b.fileName)) {
      if (a.fileRole !== b.fileRole) return a.fileRole === 'JPEG' ? -1 : 1
    }
    if (allHaveExif && a.capturedAtMs !== null && b.capturedAtMs !== null) {
      const timeDifference = a.capturedAtMs - b.capturedAtMs
      if (timeDifference !== 0) return timeDifference
    }
    const nameDifference = naturalNameOrder(a.fileName, b.fileName)
    return nameDifference || a.fileOrder - b.fileOrder
  })
}

function matchQr(
  project: BatchQrImportProject,
  students: BatchQrImportStudent[],
  qr: QrResult,
): { student: BatchQrImportStudent | null; status: 'verified' | 'unscoped' | 'unknown'; reason: string | null } {
  const student = students.find((candidate) =>
    normalized(candidate.generatedStudentId) === normalized(qr.studentId),
  )
  const qrName = `${qr.firstName ?? ''} ${qr.lastName ?? ''}`.trim()
  if (qr.projectName && normalized(qr.projectName) !== normalized(project.schoolName)) {
    return {
      student: null,
      status: 'unknown',
      reason: `This QR belongs to "${qr.projectName}", not "${project.schoolName}".`,
    }
  }
  if (!student) {
    return {
      student: null,
      status: 'unknown',
      reason: `Student ID "${qr.studentId}" is not in this project.`,
    }
  }
  if (
    (qr.firstName && normalized(qr.firstName) !== normalized(student.firstName))
    || (qr.lastName && normalized(qr.lastName) !== normalized(student.lastName))
  ) {
    return {
      student: null,
      status: 'unknown',
      reason: `The name on QR "${qrName}" does not match ${student.firstName} ${student.lastName}.`,
    }
  }
  if (qr.className && normalized(qr.className) !== normalized(student.className)) {
    return {
      student: null,
      status: 'unknown',
      reason: `The QR class "${qr.className}" does not match ${student.className}.`,
    }
  }
  if (!qr.projectName) {
    return {
      student,
      status: 'unscoped',
      reason: 'This older QR has no project name; confirm its suggested student before importing.',
    }
  }
  return { student, status: 'verified', reason: null }
}

function timestampDistance(a: number | null, b: number | null): number {
  if (a === null || b === null) return 0
  return Math.abs(a - b)
}

function reviewForActive(active: ActiveSequence | null): {
  sequenceId: string | null
  studentId: number | null
  status: 'ready' | 'needs_review'
  reason: string | null
} {
  if (!active) {
    return {
      sequenceId: null,
      studentId: null,
      status: 'needs_review',
      reason: 'Portrait appears before a verified QR slate.',
    }
  }
  if (!active.verified) {
    return {
      sequenceId: active.id,
      studentId: active.studentId,
      status: 'needs_review',
      reason: active.reason ?? 'The QR sequence needs confirmation.',
    }
  }
  return {
    sequenceId: active.id,
    studentId: active.studentId,
    status: 'needs_review',
    reason: 'Confirm this is an individual portrait or mark it as a group photo.',
  }
}

/**
 * Plans an import without moving files or mutating the live watcher timeline.
 * Each camera gets an independent QR sequence, and every uncertain marker
 * clears the active identity until a valid slate or manual review intervenes.
 */
export function planBatchQrImport(
  project: BatchQrImportProject,
  students: BatchQrImportStudent[],
  candidates: BatchQrImportCandidate[],
): BatchQrImportPlanItem[] {
  const byCamera = new Map<string, BatchQrImportCandidate[]>()
  for (const candidate of candidates) {
    const key = cameraKey(candidate.cameraLabel)
    const group = byCamera.get(key) ?? []
    group.push(candidate)
    byCamera.set(key, group)
  }

  const planByPath = new Map<string, BatchQrImportPlanItem>()
  const finalOrder: string[] = []
  for (const [camera, cameraCandidates] of byCamera) {
    const ordered = orderCameraCandidates(cameraCandidates)
    const cameraNeedsReview = !ordered.every((item) =>
      item.timeSource === 'exif' && Number.isFinite(item.capturedAtMs),
    )
    let active: ActiveSequence | null = null
    let sequenceNumber = 0
    const jpegAssignments: BatchQrImportPlanItem[] = []

    for (const candidate of ordered) {
      finalOrder.push(candidate.filePath)
      if (candidate.duplicate) {
        planByPath.set(candidate.filePath, {
          candidate,
          sequenceId: null,
          status: 'duplicate',
          qrStatus: candidate.qrResult ? 'verified' : 'none',
          studentId: null,
          detectedStudentId: null,
          isQrSlate: false,
          reason: 'This file was already imported into this project.',
        })
        continue
      }

      let plan: BatchQrImportPlanItem
      if (candidate.fileRole === 'JPEG' && candidate.qrResult) {
        const match = matchQr(project, students, candidate.qrResult)
        sequenceNumber++
        const sequenceId = `${camera}:${sequenceNumber}`
        if (match.status === 'verified' && match.student) {
          active = { id: sequenceId, studentId: match.student.id, verified: true, reason: null }
          plan = {
            candidate,
            sequenceId,
            status: 'qr_slate',
            qrStatus: 'verified',
            studentId: null,
            detectedStudentId: match.student.id,
            isQrSlate: true,
            reason: null,
          }
        } else {
          active = {
            id: sequenceId,
            studentId: match.student?.id ?? null,
            verified: false,
            reason: match.reason,
          }
          plan = {
            candidate,
            sequenceId,
            status: 'needs_review',
            qrStatus: match.status,
            studentId: null,
            detectedStudentId: match.student?.id ?? null,
            isQrSlate: true,
            reason: match.reason,
          }
        }
      } else if (candidate.fileRole === 'JPEG' && candidate.possibleQrSlate) {
        sequenceNumber++
        const sequenceId = `${camera}:${sequenceNumber}`
        active = {
          id: sequenceId,
          studentId: null,
          verified: false,
          reason: 'A QR-like slate was detected, but its code could not be read.',
        }
        plan = {
          candidate,
          sequenceId,
          status: 'needs_review',
          qrStatus: 'unreadable',
          studentId: null,
          detectedStudentId: null,
          isQrSlate: true,
          reason: active.reason,
        }
      } else {
        const assignment = reviewForActive(active)
        plan = {
          candidate,
          sequenceId: assignment.sequenceId,
          status: assignment.status,
          qrStatus: 'none',
          studentId: assignment.studentId,
          detectedStudentId: null,
          isQrSlate: false,
          reason: assignment.reason,
        }
      }

      if (candidate.timeSource === 'missing') {
        plan.status = 'needs_review'
        plan.reason = `${plan.reason ? `${plan.reason} ` : ''}Capture time is missing; confirm the filename order.`
      }
      if (cameraNeedsReview && plan.status === 'needs_review' && plan.studentId !== null) {
        plan.reason = `${plan.reason ? `${plan.reason} ` : ''}Some capture times are missing; confirm this camera card’s filename sequence.`
      }

      planByPath.set(candidate.filePath, plan)
      if (candidate.fileRole === 'JPEG' && !plan.isQrSlate) jpegAssignments.push(plan)
      if (candidate.fileRole === 'JPEG' && plan.isQrSlate) jpegAssignments.push(plan)
    }

    for (const candidate of ordered.filter((item) => item.fileRole === 'RAW' && !item.duplicate)) {
      const pair = jpegAssignments
        .filter((jpeg) =>
          baseName(jpeg.candidate.fileName) === baseName(candidate.fileName)
          && jpeg.candidate.cameraLabel === candidate.cameraLabel
          && timestampDistance(jpeg.candidate.capturedAtMs, candidate.capturedAtMs) <= 120_000,
        )
        .sort((a, b) =>
          timestampDistance(a.candidate.capturedAtMs, candidate.capturedAtMs)
          - timestampDistance(b.candidate.capturedAtMs, candidate.capturedAtMs),
        )[0]
      if (pair) {
        planByPath.set(candidate.filePath, {
          candidate,
          sequenceId: pair.sequenceId,
          status: pair.status,
          qrStatus: pair.qrStatus,
          studentId: pair.studentId,
          detectedStudentId: pair.detectedStudentId,
          isQrSlate: pair.isQrSlate,
          reason: pair.reason,
        })
        continue
      }
      planByPath.set(candidate.filePath, {
        candidate,
        sequenceId: null,
        status: 'needs_review',
        qrStatus: 'none',
        studentId: null,
        detectedStudentId: null,
        isQrSlate: false,
        reason: candidate.timeSource === 'missing'
          ? 'Capture time is missing and there is no matching JPEG; confirm this RAW file.'
          : 'No matching JPEG exists; confirm the RAW assignment.',
      })
    }
  }

  return finalOrder
    .map((filePath) => planByPath.get(filePath))
    .filter((item): item is BatchQrImportPlanItem => item !== undefined)
}

