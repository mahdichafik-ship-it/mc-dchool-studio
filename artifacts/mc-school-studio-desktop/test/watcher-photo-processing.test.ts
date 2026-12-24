import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import {
  advanceSequence,
  createSequenceState,
  resolveQueuedPortraitTarget,
  sortCaptureFiles,
  type CaptureFile,
} from '../src/main/lib/photoSequence.ts'
import type { WatchedPhotoStore } from '../src/main/lib/watchedPhotoProcessor.ts'
import { processWatchedPhoto } from '../src/main/lib/watchedPhotoProcessor.ts'

const jpegBytes = Buffer.from('sample-smart-shooter-jpeg')
const timestamp = '2026-08-28T12:00:00.000Z'

test('watcher burst lets a preceding QR marker govern only following queued portraits', () => {
  const state = createSequenceState()
  const burst: CaptureFile[] = [
    {
      filePath: '/watch/portrait-before.jpg',
      fileName: 'portrait-before.jpg',
      capturedAtMs: 3,
      arrivalOrder: 1,
      selectedStudentId: null,
      assignmentSource: 'none',
    },
    {
      filePath: '/watch/marker-a.jpg',
      fileName: 'marker-a.jpg',
      capturedAtMs: 1,
      arrivalOrder: 0,
      selectedStudentId: null,
      assignmentSource: 'none',
    },
    {
      filePath: '/watch/marker-b.jpg',
      fileName: 'marker-b.jpg',
      capturedAtMs: 5,
      arrivalOrder: 2,
      selectedStudentId: null,
      assignmentSource: 'none',
    },
  ]

  const ordered = sortCaptureFiles(burst)
  assert.deepEqual(ordered.map((capture) => capture.fileName), [
    'marker-a.jpg',
    'portrait-before.jpg',
    'marker-b.jpg',
  ])

  assert.deepEqual(
    advanceSequence(state, { kind: 'marker', studentId: 11, reference: 'A' }),
    { kind: 'marker', studentId: 11 },
  )
  const portraitTarget = resolveQueuedPortraitTarget(state, null, 'none')
  assert.equal(portraitTarget, 11)

  assert.deepEqual(
    advanceSequence(state, { kind: 'marker', studentId: 22, reference: 'B' }),
    { kind: 'marker', studentId: 22 },
  )
  assert.equal(portraitTarget, 11)
})

function createStore() {
  const projects = [
    { id: 1, schoolName: 'Example School', photoDate: null, address: null, contactName: null, contactEmail: null, contactPhone: null, notes: null, watchFolder: null, createdAt: timestamp, updatedAt: timestamp },
    { id: 2, schoolName: 'Other School', photoDate: null, address: null, contactName: null, contactEmail: null, contactPhone: null, notes: null, watchFolder: null, createdAt: timestamp, updatedAt: timestamp },
  ]
  const classes = [
    { id: 1, projectId: 1, className: 'Class 3', createdAt: timestamp, updatedAt: timestamp },
    { id: 2, projectId: 2, className: 'Class 9', createdAt: timestamp, updatedAt: timestamp },
  ]
  const students = [
    { id: 1, projectId: 1, classId: 1, firstName: 'John', lastName: 'Smith', generatedStudentId: '001234', email: null, phone: null, simpleQr: null, jsonQr: null, createdAt: timestamp, updatedAt: timestamp },
    { id: 2, projectId: 2, classId: 2, firstName: 'Other', lastName: 'Student', generatedStudentId: '009999', email: null, phone: null, simpleQr: null, jsonQr: null, createdAt: timestamp, updatedAt: timestamp },
    { id: 3, projectId: 1, classId: 1, firstName: 'Dina', lastName: 'Zaki', generatedStudentId: 'AB12', email: null, phone: null, simpleQr: null, jsonQr: null, createdAt: timestamp, updatedAt: timestamp },
  ]
  const photos: ReturnType<WatchedPhotoStore['insertPhoto']>[] = []

  const store: WatchedPhotoStore = {
    findProject: (projectId) => projects.find((project) => project.id === projectId),
    listStudents: (projectId) => students.filter((student) => student.projectId === projectId),
    findStudent: (projectId, generatedStudentId) =>
      students.find(
        (student) =>
          student.projectId === projectId &&
          student.generatedStudentId === generatedStudentId,
      ),
    findClass: (classId) => classes.find((classRow) => classRow.id === classId),
    insertPhoto: (photo) => {
      const saved = {
        id: photos.length + 1,
        uploadStatus: null,
        fileUrl: null,
        createdAt: timestamp,
        ...photo,
      }
      photos.push(saved)
      return saved
    },
  }

  return { store, photos }
}

function createFixture(fileName: string) {
  const root = mkdtempSync(join(tmpdir(), 'mc-school-studio-watcher-'))
  const sourcePath = join(root, 'smart-shooter', fileName)
  mkdirSync(dirname(sourcePath), { recursive: true })
  writeFileSync(sourcePath, jpegBytes)
  return {
    root,
    sourcePath,
    photosDir: join(root, 'organized'),
  }
}

function cleanup(root: string) {
  rmSync(root, { recursive: true, force: true })
}

test('stores one full-resolution student copy and keeps the dropped source untouched', async () => {
  const fixture = createFixture('Smith_John_class_school-001234.jpg')
  const { store, photos } = createStore()

  try {
    const result = await processWatchedPhoto(1, fixture.sourcePath, {
      store,
      photosDir: fixture.photosDir,
      readQr: async () => {
        throw new Error('filename match should not need QR fallback')
      },
    })

    assert.equal(result.kind, 'matched')
    if (result.kind !== 'matched') return
    assert.equal(result.student.id, 1)

    const destination = join(
      fixture.photosDir,
      '1_Example School',
      'Class 3',
      'John_Smith_001234',
      'John_Smith_001234_Smith_John_class_school_001234.jpg',
    )
    assert.equal(existsSync(destination), true)
    assert.deepEqual(readFileSync(destination), jpegBytes)
    assert.equal(
      existsSync(join(fixture.root, 'job', 'Images', 'JPEG', 'Originals', 'John_Smith_001234.jpg')),
      false,
    )
    assert.equal(existsSync(fixture.sourcePath), true)
    assert.deepEqual(readFileSync(fixture.sourcePath), jpegBytes)
    assert.equal(photos[0]?.studentId, 1)
    assert.equal(photos[0]?.isMatched, true)
    assert.equal(photos[0]?.filePath, destination)
  } finally {
    cleanup(fixture.root)
  }
})

test('emits a local preview before the managed copy and database persistence', async () => {
  const fixture = createFixture('DSC_8290.jpg')
  const { store, photos } = createStore()
  const destination = join(
    fixture.photosDir,
    '1_Example School',
    'Class 3',
    'Dina_Zaki_AB12',
    'Dina_Zaki_AB12_DSC_8290.jpg',
  )
  const stages: string[] = []

  try {
    const result = await processWatchedPhoto(1, fixture.sourcePath, {
      store,
      photosDir: fixture.photosDir,
      readQr: async () => null,
      targetStudentId: 3,
      onPreviewReady: async (context) => {
        stages.push(`preview:${context.student.id}`)
        assert.equal(existsSync(destination), false)
        assert.equal(photos.length, 0)
        return 'data:image/jpeg;base64,preview'
      },
    })

    assert.equal(result.kind, 'matched')
    assert.deepEqual(stages, ['preview:3'])
    assert.equal(existsSync(destination), true)
    assert.equal(photos.length, 1)
  } finally {
    cleanup(fixture.root)
  }
})

test('can defer original persistence until after the preview is ready', async () => {
  const fixture = createFixture('DSC_8292.jpg')
  const { store, photos } = createStore()
  const destination = join(
    fixture.photosDir,
    '1_Example School',
    'Class 3',
    'Dina_Zaki_AB12',
    'Dina_Zaki_AB12_DSC_8292.jpg',
  )

  try {
    const result = await processWatchedPhoto(1, fixture.sourcePath, {
      store,
      photosDir: fixture.photosDir,
      readQr: async () => null,
      targetStudentId: 3,
      deferPersistence: true,
      onPreviewReady: async () => 'mc-preview://capture',
    })

    assert.equal(result.kind, 'matched-pending')
    assert.equal(existsSync(destination), false)
    assert.equal(photos.length, 0)
    assert.equal(existsSync(fixture.sourcePath), true)

    if (result.kind !== 'matched-pending') return
    await result.persist()
    assert.equal(existsSync(destination), true)
    assert.deepEqual(readFileSync(destination), jpegBytes)
    assert.equal(photos.length, 1)
    assert.equal(existsSync(fixture.sourcePath), true)
  } finally {
    cleanup(fixture.root)
  }
})

test('matches a barcode-renamed JPEG with a numeric frame suffix without QR fallback', async () => {
  const fixture = createFixture('Smith_John_class_school_001234_595.JPG')
  const { store, photos } = createStore()
  let qrReadAttempted = false

  try {
    const result = await processWatchedPhoto(1, fixture.sourcePath, {
      store,
      photosDir: fixture.photosDir,
      readQr: async () => {
        qrReadAttempted = true
        return { studentId: '009999' }
      },
    })

    assert.equal(result.kind, 'matched')
    assert.equal(qrReadAttempted, false)
    if (result.kind !== 'matched') return
    assert.equal(result.student.id, 1)

    const destination = join(
      fixture.photosDir,
      '1_Example School',
      'Class 3',
      'John_Smith_001234',
      'John_Smith_001234_Smith_John_class_school_001234_595.JPG',
    )
    assert.equal(existsSync(destination), true)
    assert.equal(existsSync(fixture.sourcePath), true)
    assert.deepEqual(readFileSync(destination), jpegBytes)
    assert.deepEqual(readFileSync(fixture.sourcePath), jpegBytes)
    assert.equal(photos[0]?.studentId, 1)
    assert.equal(photos[0]?.filePath, destination)
  } finally {
    cleanup(fixture.root)
  }
})

test('matches a barcode-renamed JPEG when Smart Shooter changes ID casing', async () => {
  const fixture = createFixture('ZAKI_Dina_class_school-ab12_596.JPG')
  const { store } = createStore()
  try {
    let qrRead = false
    const result = await processWatchedPhoto(1, fixture.sourcePath, {
      store,
      photosDir: fixture.photosDir,
      readQr: async () => {
        qrRead = true
        return null
      },
    })

    assert.equal(result.kind, 'matched')
    assert.equal(qrRead, false)
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('leaves an ID belonging to another project unmatched', async () => {
  const fixture = createFixture('Smith_John_class_school-009999.jpg')
  const { store, photos } = createStore()

  try {
    const result = await processWatchedPhoto(1, fixture.sourcePath, {
      store,
      photosDir: fixture.photosDir,
      readQr: async () => null,
    })

    assert.equal(result.kind, 'unmatched')
    assert.equal(existsSync(fixture.sourcePath), true)
    assert.equal(photos[0]?.studentId, null)
    assert.equal(photos[0]?.isMatched, false)
    assert.equal(
      existsSync(join(fixture.photosDir, '1_Example School', 'Unassigned', 'Smith_John_class_school-009999.jpg')),
      true,
    )
  } finally {
    cleanup(fixture.root)
  }
})

test('leaves malformed Smart Shooter filenames unmatched instead of guessing a student', async () => {
  const fixture = createFixture('Smith_John_class_school.jpg')
  const { store, photos } = createStore()

  try {
    const result = await processWatchedPhoto(1, fixture.sourcePath, {
      store,
      photosDir: fixture.photosDir,
      readQr: async () => null,
    })

    assert.equal(result.kind, 'unmatched')
    assert.equal(existsSync(fixture.sourcePath), true)
    assert.equal(photos[0]?.studentId, null)
    assert.equal(photos[0]?.isMatched, false)
  } finally {
    cleanup(fixture.root)
  }
})

test('routes a JPEG without a filename or QR identity to the selected student', async () => {
  const fixture = createFixture('DSC_8291.jpg')
  const { store, photos } = createStore()

  try {
    const result = await processWatchedPhoto(1, fixture.sourcePath, {
      store,
      photosDir: fixture.photosDir,
      readQr: async () => {
        throw new Error('selected student should bypass QR fallback')
      },
      targetStudentId: 3,
    })

    assert.equal(result.kind, 'matched')
    if (result.kind !== 'matched') return
    assert.equal(result.student.id, 3)
    assert.equal(photos[0]?.studentId, 3)
    assert.equal(
      photos[0]?.filePath,
      join(fixture.photosDir, '1_Example School', 'Class 3', 'Dina_Zaki_AB12', 'Dina_Zaki_AB12_DSC_8291.jpg'),
    )
    assert.equal(existsSync(fixture.sourcePath), true)
  } finally {
    cleanup(fixture.root)
  }
})

test('uses the selected student instead of a conflicting Smart Shooter filename', async () => {
  const fixture = createFixture('Smith_John_class_school-001234.jpg')
  const { store, photos } = createStore()

  try {
    const result = await processWatchedPhoto(1, fixture.sourcePath, {
      store,
      photosDir: fixture.photosDir,
      readQr: async () => null,
      targetStudentId: 3,
    })

    assert.equal(result.kind, 'matched')
    if (result.kind !== 'matched') return
    assert.equal(result.student.id, 3)
    assert.equal(photos[0]?.studentId, 3)
    assert.equal(
      photos[0]?.filePath,
      join(
        fixture.photosDir,
        '1_Example School',
        'Class 3',
        'Dina_Zaki_AB12',
        'Dina_Zaki_AB12_Smith_John_class_school_001234.jpg',
      ),
    )
    assert.equal(existsSync(fixture.sourcePath), true)
  } finally {
    cleanup(fixture.root)
  }
})

test('keeps the explicit drop target when the active selection changes during processing', async () => {
  const fixture = createFixture('DSC_8293.jpg')
  const { store, photos } = createStore()
  let activeSelection = 3

  try {
    const result = await processWatchedPhoto(1, fixture.sourcePath, {
      store,
      photosDir: fixture.photosDir,
      readQr: async () => null,
      targetStudentId: activeSelection,
      onPreviewReady: async () => {
        // Simulate the photographer selecting another roster row while the
        // original drop is still being prepared.
        activeSelection = 1
        return null
      },
    })

    assert.equal(result.kind, 'matched')
    if (result.kind !== 'matched') return
    assert.equal(result.student.id, 3)
    assert.equal(photos[0]?.studentId, 3)
    assert.equal(activeSelection, 1)
  } finally {
    cleanup(fixture.root)
  }
})

test('rejects a selected student from another project', async () => {
  const fixture = createFixture('DSC_8292.jpg')
  const { store, photos } = createStore()

  try {
    const result = await processWatchedPhoto(1, fixture.sourcePath, {
      store,
      photosDir: fixture.photosDir,
      readQr: async () => null,
      targetStudentId: 2,
    })

    assert.equal(result.kind, 'unmatched')
    if (result.kind !== 'unmatched') return
    assert.match(result.reason, /was not found in this project/)
    assert.equal(photos[0]?.studentId, null)
  } finally {
    cleanup(fixture.root)
  }
})
