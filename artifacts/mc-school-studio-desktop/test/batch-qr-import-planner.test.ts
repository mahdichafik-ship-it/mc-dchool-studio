import { strict as assert } from 'node:assert'
import test from 'node:test'
import {
  isConfirmedQrSlateForArchive,
  planBatchQrImport,
  type BatchQrImportCandidate,
  type BatchQrImportStudent,
} from '../src/main/lib/batchQrImportPlanner.ts'

const project = { schoolName: 'School A' }
const students: BatchQrImportStudent[] = [
  { id: 10, generatedStudentId: 'A', firstName: 'Ava', lastName: 'Able', className: 'Class 1' },
  { id: 20, generatedStudentId: 'B', firstName: 'Ben', lastName: 'Baker', className: 'Class 1' },
]

function candidate(
  fileOrder: number,
  fileName: string,
  overrides: Partial<BatchQrImportCandidate> = {},
): BatchQrImportCandidate {
  return {
    fileOrder,
    fileName,
    filePath: `/camera/${fileName}`,
    fileRole: 'JPEG',
    capturedAtMs: fileOrder * 1_000,
    timeSource: 'exif',
    cameraLabel: 'Nikon Z9 / body-1',
    contentHash: `hash-${fileName}`,
    ...overrides,
  }
}

function qr(studentId: string, firstName: string, lastName: string, projectName = 'School A') {
  return {
    studentId,
    firstName,
    lastName,
    projectName,
    className: 'Class 1',
    raw: JSON.stringify({ studentId, firstName, lastName, project: projectName, class: 'Class 1' }),
  }
}

test('repeated student QR sequences combine into the same student assignment', () => {
  const candidates = [
    candidate(1, 'DSC_0001.JPG', { qrResult: qr('A', 'Ava', 'Able') }),
    candidate(2, 'DSC_0002.JPG'),
    candidate(3, 'DSC_0003.JPG'),
    candidate(4, 'DSC_0004.JPG'),
    candidate(5, 'DSC_0005.JPG', { qrResult: qr('B', 'Ben', 'Baker') }),
    candidate(6, 'DSC_0006.JPG'),
    candidate(7, 'DSC_0007.JPG'),
    candidate(8, 'DSC_0008.JPG', { qrResult: qr('A', 'Ava', 'Able') }),
    candidate(9, 'DSC_0009.JPG'),
    candidate(10, 'DSC_0010.JPG'),
  ]

  const plan = planBatchQrImport(project, students, candidates)
  const reviewForA = plan.filter((item) => item.status === 'needs_review' && item.studentId === 10)
  const reviewForB = plan.filter((item) => item.status === 'needs_review' && item.studentId === 20)
  const slates = plan.filter((item) => item.isQrSlate)

  assert.equal(reviewForA.length, 5)
  assert.equal(reviewForB.length, 2)
  assert.equal(slates.length, 3)
  assert.equal(plan.filter((item) => item.status === 'ready').length, 0)
})

test('an unreadable QR-like frame holds following portraits until the next valid QR', () => {
  const plan = planBatchQrImport(project, students, [
    candidate(1, 'DSC_0001.JPG', { qrResult: qr('A', 'Ava', 'Able') }),
    candidate(2, 'DSC_0002.JPG'),
    candidate(3, 'DSC_0003.JPG', { possibleQrSlate: true }),
    candidate(4, 'DSC_0004.JPG'),
    candidate(5, 'DSC_0005.JPG', { qrResult: qr('B', 'Ben', 'Baker') }),
    candidate(6, 'DSC_0006.JPG'),
  ])

  assert.equal(plan[2].status, 'needs_review')
  assert.equal(plan[2].qrStatus, 'unreadable')
  assert.equal(plan[2].isQrSlate, true)
  assert.equal(plan[3].status, 'needs_review')
  assert.equal(plan[3].studentId, null)
  assert.equal(plan[5].status, 'needs_review')
  assert.equal(plan[5].studentId, 20)
})

test('portraits before the first valid QR stay in review', () => {
  const plan = planBatchQrImport(project, students, [
    candidate(1, 'DSC_0001.JPG'),
    candidate(2, 'DSC_0002.JPG', { qrResult: qr('A', 'Ava', 'Able') }),
    candidate(3, 'DSC_0003.JPG'),
  ])

  assert.equal(plan[0].status, 'needs_review')
  assert.match(plan[0].reason ?? '', /before a verified QR/)
  assert.equal(plan[2].status, 'needs_review')
  assert.equal(plan[2].studentId, 10)
})

test('a QR scoped to another project clears the active student and holds following files', () => {
  const plan = planBatchQrImport(project, students, [
    candidate(1, 'DSC_0001.JPG', { qrResult: qr('A', 'Ava', 'Able', 'Other School') }),
    candidate(2, 'DSC_0002.JPG'),
    candidate(3, 'DSC_0003.JPG', { qrResult: qr('B', 'Ben', 'Baker') }),
    candidate(4, 'DSC_0004.JPG'),
  ])

  assert.equal(plan[0].status, 'needs_review')
  assert.match(plan[0].reason ?? '', /belongs to "Other School"/)
  assert.equal(plan[1].status, 'needs_review')
  assert.equal(plan[1].studentId, null)
  assert.equal(plan[3].studentId, 20)
})

test('legacy unscoped QR gives a suggestion but never auto-assigns the sequence', () => {
  const plan = planBatchQrImport(project, students, [
    candidate(1, 'DSC_0001.JPG', {
      qrResult: {
        studentId: 'A',
        firstName: 'Ava',
        lastName: 'Able',
        raw: 'Ava.Able.A',
      },
    }),
    candidate(2, 'DSC_0002.JPG'),
  ])

  assert.equal(plan[0].status, 'needs_review')
  assert.equal(plan[0].qrStatus, 'unscoped')
  assert.equal(plan[0].detectedStudentId, 10)
  assert.equal(plan[1].status, 'needs_review')
  assert.equal(plan[1].studentId, 10)
})

test('JPEG and RAW companions inherit the same sequence and QR slate status', () => {
  const plan = planBatchQrImport(project, students, [
    candidate(1, 'DSC_0001.JPG', { qrResult: qr('A', 'Ava', 'Able') }),
    candidate(2, 'DSC_0002.JPG'),
    candidate(3, 'DSC_0002.NEF', { fileRole: 'RAW' }),
  ])

  assert.equal(plan[2].status, 'needs_review')
  assert.equal(plan[2].studentId, 10)
  assert.equal(plan[2].sequenceId, plan[1].sequenceId)
})

test('missing EXIF uses natural filename order but keeps affected files in review', () => {
  const plan = planBatchQrImport(project, students, [
    candidate(2, 'DSC_0002.JPG', { capturedAtMs: null, timeSource: 'missing' }),
    candidate(1, 'DSC_0001.JPG', {
      capturedAtMs: null,
      timeSource: 'missing',
      qrResult: qr('A', 'Ava', 'Able'),
    }),
  ])

  const photo = plan.find((item) => item.candidate.fileName === 'DSC_0002.JPG')
  assert.equal(photo?.status, 'needs_review')
  assert.equal(photo?.studentId, 10)
  assert.match(photo?.reason ?? '', /Capture time is missing/)
})

test('keeps QR timelines independent when multiple camera bodies share a card folder', () => {
  const plan = planBatchQrImport(project, students, [
    candidate(1, 'A-0001.JPG', {
      cameraLabel: 'Nikon Z9 · 001',
      qrResult: qr('A', 'Ava', 'Able'),
    }),
    candidate(2, 'B-0001.JPG', {
      cameraLabel: 'Nikon Z6 · 002',
    }),
    candidate(3, 'B-0002.JPG', {
      cameraLabel: 'Nikon Z6 · 002',
      qrResult: qr('B', 'Ben', 'Baker'),
    }),
    candidate(4, 'A-0002.JPG', {
      cameraLabel: 'Nikon Z9 · 001',
    }),
    candidate(5, 'B-0003.JPG', {
      cameraLabel: 'Nikon Z6 · 002',
    }),
  ])
  const byName = new Map(plan.map((item) => [item.candidate.fileName, item]))

  assert.equal(byName.get('B-0001.JPG')?.status, 'needs_review')
  assert.equal(byName.get('A-0002.JPG')?.status, 'needs_review')
  assert.equal(byName.get('A-0002.JPG')?.studentId, 10)
  assert.equal(byName.get('B-0003.JPG')?.status, 'needs_review')
  assert.equal(byName.get('B-0003.JPG')?.studentId, 20)
})

test('only archives confirmed QR slates and leaves uncertain candidates for review', () => {
  assert.equal(isConfirmedQrSlateForArchive({
    isQrSlate: true,
    status: 'qr_slate',
    manualOverride: false,
    qrStatus: 'verified',
  }), true)
  assert.equal(isConfirmedQrSlateForArchive({
    isQrSlate: true,
    status: 'needs_review',
    manualOverride: false,
    qrStatus: 'unreadable',
  }), false)
  assert.equal(isConfirmedQrSlateForArchive({
    isQrSlate: true,
    status: 'qr_slate',
    manualOverride: true,
    qrStatus: 'unreadable',
  }), true)
  assert.equal(isConfirmedQrSlateForArchive({
    isQrSlate: true,
    status: 'failed',
    manualOverride: true,
    qrStatus: 'unreadable',
  }), true)
  assert.equal(isConfirmedQrSlateForArchive({
    isQrSlate: false,
    status: 'ready',
    manualOverride: false,
    qrStatus: 'none',
  }), false)
})

test('does not pair equal filenames from different camera bodies', () => {
  const plan = planBatchQrImport(project, students, [
    candidate(1, 'DSC_0001.JPG', {
      cameraLabel: 'Nikon Z9 · 001',
      qrResult: qr('A', 'Ava', 'Able'),
    }),
    candidate(2, 'DSC_0002.JPG', {
      cameraLabel: 'Nikon Z9 · 001',
    }),
    candidate(3, 'DSC_0002.NEF', {
      fileRole: 'RAW',
      cameraLabel: 'Nikon Z6 · 002',
    }),
  ])
  const raw = plan.find((item) => item.candidate.fileRole === 'RAW')
  assert.equal(raw?.status, 'needs_review')
  assert.equal(raw?.studentId, null)
  assert.equal(raw?.sequenceId, null)
})

