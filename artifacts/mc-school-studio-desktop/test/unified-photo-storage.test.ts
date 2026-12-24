import { strict as assert } from 'node:assert'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import {
  getGroupPhotoFolder,
  getManagedGroupPhotoFolder,
  getManagedPersonPhotoFolder,
  getManagedProjectPhotoRoot,
  getManagedUnassignedPhotoFolder,
  getPersonPhotoFolder,
  getProjectPhotoRoot,
  getUnassignedPhotoFolder,
  assertManagedPhotoDestination,
  isWithinPhotoRoot,
  LEGACY_PHOTO_STORAGE_POLICY_VERSION,
  shouldUseUnifiedPhotoStorage,
  UNIFIED_PHOTO_STORAGE_ROLLOUT_AT,
  UNIFIED_PHOTO_STORAGE_POLICY_VERSION,
} from '../src/main/lib/projectPhotoStorage.ts'
import { formatUnifiedStudentPhotoName } from '../src/main/lib/photoFileNaming.ts'
import { processWatchedPhoto, type WatchedPhotoStore } from '../src/main/lib/watchedPhotoProcessor.ts'
import { relocateManagedPhotoFiles } from '../src/main/lib/managedPhotoRelocation.ts'
import { copyManagedCaptureFile } from '../src/main/lib/managedCaptureCopy.ts'
import { ensureLegacyColumns, recoverManagedPhotoMoveJournals } from '../src/main/db/migrations.ts'

const timestamp = '2026-12-23T10:00:00.000Z'

test('unified storage cutoff is fixed and inclusive across Desktop computers', () => {
  assert.equal(UNIFIED_PHOTO_STORAGE_ROLLOUT_AT, '2026-12-23T22:00:00.000Z')
  assert.equal(shouldUseUnifiedPhotoStorage('2026-12-23T21:59:59.999Z'), false)
  assert.equal(shouldUseUnifiedPhotoStorage(UNIFIED_PHOTO_STORAGE_ROLLOUT_AT), true)
  assert.equal(shouldUseUnifiedPhotoStorage('2026-12-23T22:00:00.001Z'), true)
  assert.equal(shouldUseUnifiedPhotoStorage('2026-12-23T22:00:00'), false)
  assert.equal(shouldUseUnifiedPhotoStorage('2026-12-23T23:00:00+01:00'), true)
  assert.equal(shouldUseUnifiedPhotoStorage(undefined), false)
  assert.equal(shouldUseUnifiedPhotoStorage('not-a-timestamp'), false)
})

test('projectPhotoStorage keeps legacy v1 roots unchanged and prefixes v2 roots with stable ID', () => {
  const photosDir = '/tmp/photos'
  const v1Project = {
    id: 5,
    cloudId: 19,
    schoolName: 'Yassamine Kenitra 2026-2027',
    photoStoragePolicyVersion: LEGACY_PHOTO_STORAGE_POLICY_VERSION,
  }
  const v2Project = {
    ...v1Project,
    photoStoragePolicyVersion: UNIFIED_PHOTO_STORAGE_POLICY_VERSION,
  }
  const person = { firstName: 'Omar', lastName: 'Ajar', generatedStudentId: '5108ABC' }

  assert.equal(getProjectPhotoRoot(photosDir, v1Project), join(photosDir, 'Yassamine Kenitra 2026-2027'))
  assert.equal(getProjectPhotoRoot(photosDir, v2Project), join(photosDir, '19_Yassamine Kenitra 2026-2027'))
  assert.equal(
    getProjectPhotoRoot(photosDir, { id: 5, cloudId: null, schoolName: 'Offline Test', photoStoragePolicyVersion: 2 }),
    join(photosDir, '5_Offline Test'),
  )
  assert.equal(
    getPersonPhotoFolder(photosDir, v2Project, 'PS2-1', person),
    join(photosDir, '19_Yassamine Kenitra 2026-2027', 'PS2-1', 'Omar_Ajar_5108ABC'),
  )
  assert.equal(
    getGroupPhotoFolder(photosDir, v2Project, 'PS2-1', 'Class Photo'),
    join(photosDir, '19_Yassamine Kenitra 2026-2027', 'PS2-1', 'Class Photo'),
  )
  assert.equal(
    getUnassignedPhotoFolder(photosDir, v2Project),
    join(photosDir, '19_Yassamine Kenitra 2026-2027', 'Unassigned'),
  )
})

test('managed photo roots stay stable when cloud identity and rollout policy change', () => {
  const photosDir = '/tmp/photos'
  const project = { id: 7, cloudId: null, schoolName: 'New School', photoStoragePolicyVersion: 1 }
  const root = getManagedProjectPhotoRoot(photosDir, project)

  assert.equal(root, join(photosDir, '7_New School'))
  assert.equal(
    getManagedProjectPhotoRoot(photosDir, {
      ...project,
      cloudId: 91,
      photoStoragePolicyVersion: 2,
    }),
    root,
  )
  assert.equal(
    getManagedPersonPhotoFolder(photosDir, project, 'Class A', {
      firstName: 'Mina', lastName: 'Ali', generatedStudentId: 'MINA001',
    }),
    join(root, 'Class A', 'Mina_Ali_MINA001'),
  )
  assert.equal(
    getManagedGroupPhotoFolder(photosDir, project, 'Class A', 'Class Photo'),
    join(root, 'Class A', 'Class Photo'),
  )
  assert.equal(getManagedUnassignedPhotoFolder(photosDir, project), join(root, 'Unassigned'))
  assert.equal(isWithinPhotoRoot(photosDir, join(root, 'Unassigned', 'image.jpg')), true)
  assert.equal(isWithinPhotoRoot(photosDir, join('/tmp', 'Jobs', 'image.jpg')), false)
  assertManagedPhotoDestination(photosDir, join(root, 'Unassigned', 'image.jpg'))
  assert.throws(
    () => assertManagedPhotoDestination(photosDir, join('/tmp', 'Jobs', 'image.jpg')),
    /under the managed PHOTOS folder/,
  )
})

test('formatUnifiedStudentPhotoName uses the same readable naming for JPEG and RAW', () => {
  assert.equal(
    formatUnifiedStudentPhotoName('Omar', 'Ajar', '5108ABC', 'DSC_1234.JPG'),
    'Omar_Ajar_5108ABC_DSC_1234.JPG',
  )
  assert.equal(
    formatUnifiedStudentPhotoName('Omar', 'Ajar', '5108ABC', 'DSC_1234.NEF'),
    'Omar_Ajar_5108ABC_DSC_1234.NEF',
  )
})

test('processWatchedPhoto stores matched and unmatched captures in PHOTOS for both policy versions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vc-unified-storage-'))
  try {
    const photosDir = join(root, 'PHOTOS')
    const spoolDir = join(root, 'Spool')
    mkdirSync(spoolDir, { recursive: true })
    const v1Source = join(spoolDir, 'DSC_0001.JPG')
    const v2MatchedSource = join(spoolDir, 'DSC_0002.JPG')
    const v2UnmatchedSource = join(spoolDir, 'DSC_0003.JPG')
    const v1UnmatchedSource = join(spoolDir, 'DSC_0004.JPG')
    writeFileSync(v1Source, Buffer.from('v1-jpeg-bytes'))
    writeFileSync(v2MatchedSource, Buffer.from('v2-matched-bytes'))
    writeFileSync(v2UnmatchedSource, Buffer.from('v2-unmatched-bytes'))
    writeFileSync(v1UnmatchedSource, Buffer.from('v1-unmatched-bytes'))

    const projects = [
      {
        id: 1,
        cloudId: 101,
        schoolName: 'Legacy School',
        projectType: 'school' as const,
        photoStoragePolicyVersion: 1,
        photoDate: null,
        address: null,
        contactName: null,
        contactEmail: null,
        contactPhone: null,
        notes: null,
        watchFolder: null,
        finishedAt: null,
        syncStatus: 'active' as const,
        syncCompletedFiles: 0,
        syncTotalFiles: 0,
        syncFailedFiles: 0,
        syncError: null,
        archivedAt: null,
        localFilesDeletedAt: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      {
        id: 2,
        cloudId: 202,
        schoolName: 'Future School',
        projectType: 'school' as const,
        photoStoragePolicyVersion: 2,
        photoDate: null,
        address: null,
        contactName: null,
        contactEmail: null,
        contactPhone: null,
        notes: null,
        watchFolder: null,
        finishedAt: null,
        syncStatus: 'active' as const,
        syncCompletedFiles: 0,
        syncTotalFiles: 0,
        syncFailedFiles: 0,
        syncError: null,
        archivedAt: null,
        localFilesDeletedAt: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ]
    const classes = [
      { id: 10, cloudId: 10, projectId: 1, className: 'CE1A', nameSyncPending: false, createdAt: timestamp, updatedAt: timestamp },
      { id: 20, cloudId: 20, projectId: 2, className: 'CE1A', nameSyncPending: false, createdAt: timestamp, updatedAt: timestamp },
    ]
    const students = [
      {
        id: 100, cloudId: 100, projectId: 1, classId: 10, classSyncPending: false,
        firstName: 'Lina', lastName: 'Bennani', generatedStudentId: 'LINA001',
        schoolId: null, email: null, phone: null, secondaryEmail: null,
        guardianFirstName: null, guardianLastName: null, company: null,
        addressLine1: null, addressLine2: null, city: null, stateProvince: null,
        zipPostalCode: null, country: null, contactNote: null, jobTitle: null,
        officeLocation: null, photoSession: null, captureNotes: null,
        simpleQr: null, jsonQr: null, createdAt: timestamp, updatedAt: timestamp,
      },
      {
        id: 200, cloudId: 200, projectId: 2, classId: 20, classSyncPending: false,
        firstName: 'Lina', lastName: 'Bennani', generatedStudentId: 'LINA002',
        schoolId: null, email: null, phone: null, secondaryEmail: null,
        guardianFirstName: null, guardianLastName: null, company: null,
        addressLine1: null, addressLine2: null, city: null, stateProvince: null,
        zipPostalCode: null, country: null, contactNote: null, jobTitle: null,
        officeLocation: null, photoSession: null, captureNotes: null,
        simpleQr: null, jsonQr: null, createdAt: timestamp, updatedAt: timestamp,
      },
    ]
    const photos: ReturnType<WatchedPhotoStore['insertPhoto']>[] = []
    const store: WatchedPhotoStore = {
      findProject: (id) => projects.find((p) => p.id === id),
      listStudents: (projectId) => students.filter((s) => s.projectId === projectId),
      findStudent: (projectId, generatedStudentId) =>
        students.find((s) => s.projectId === projectId && s.generatedStudentId === generatedStudentId),
      findClass: (id) => classes.find((c) => c.id === id),
      insertPhoto: (photo) => {
        const saved = { id: photos.length + 1, uploadStatus: null, fileUrl: null, createdAt: timestamp, ...photo }
        photos.push(saved)
        return saved
      },
    }

    const v1Result = await processWatchedPhoto(1, v1Source, {
      store,
      photosDir,
      readQr: async () => null,
      targetStudentId: 100,
    })
    assert.equal(v1Result.kind, 'matched')
    assert.equal(
      v1Result.photo.filePath,
      join(photosDir, '1_Legacy School', 'CE1A', 'Lina_Bennani_LINA001', 'Lina_Bennani_LINA001_DSC_0001.JPG'),
    )
    assert.equal(readFileSync(v1Result.photo.filePath, 'utf8'), 'v1-jpeg-bytes')
    assert.equal(existsSync(v1Source), true)

    const v2Matched = await processWatchedPhoto(2, v2MatchedSource, {
      store,
      photosDir,
      readQr: async () => null,
      targetStudentId: 200,
    })
    assert.equal(v2Matched.kind, 'matched')
    assert.equal(
      v2Matched.photo.filePath,
      join(photosDir, '2_Future School', 'CE1A', 'Lina_Bennani_LINA002', 'Lina_Bennani_LINA002_DSC_0002.JPG'),
    )
    assert.equal(readFileSync(v2Matched.photo.filePath, 'utf8'), 'v2-matched-bytes')

    const v2Unmatched = await processWatchedPhoto(2, v2UnmatchedSource, {
      store,
      photosDir,
      readQr: async () => null,
    })
    assert.equal(v2Unmatched.kind, 'unmatched')
    assert.equal(
      v2Unmatched.filePath,
      join(photosDir, '2_Future School', 'Unassigned', 'DSC_0003.JPG'),
    )
    assert.equal(readFileSync(v2Unmatched.filePath, 'utf8'), 'v2-unmatched-bytes')

    const v1Unmatched = await processWatchedPhoto(1, v1UnmatchedSource, {
      store,
      photosDir,
      readQr: async () => null,
    })
    assert.equal(v1Unmatched.kind, 'unmatched')
    assert.equal(v1Unmatched.filePath, join(photosDir, '1_Legacy School', 'Unassigned', 'DSC_0004.JPG'))
    assert.equal(readFileSync(v1Unmatched.filePath, 'utf8'), 'v1-unmatched-bytes')
    assert.equal(existsSync(v1UnmatchedSource), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('synthetic JPEG, RAW, group, and historical Jobs files obey the PHOTOS boundary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vc-photo-root-contract-'))
  try {
    const photosDir = join(root, 'MC School Studio', 'PHOTOS')
    const spoolDir = join(root, 'MC School Studio', 'Spool')
    const jobsDir = join(root, 'MC School Studio', 'Jobs', 'legacy-project', 'Images', 'JPEG', 'Originals')
    mkdirSync(spoolDir, { recursive: true })
    mkdirSync(jobsDir, { recursive: true })

    const historicalPath = join(jobsDir, 'legacy.jpg')
    writeFileSync(historicalPath, Buffer.from('historical-jobs-photo'))
    const historicalRecord = { filePath: historicalPath }
    const historicalHash = createHash('sha256').update(readFileSync(historicalPath)).digest('hex')

    const projects = [
      { id: 11, cloudId: null, schoolName: 'Before Cutoff', photoStoragePolicyVersion: 1 },
      { id: 12, cloudId: 812, schoolName: 'After Cutoff', photoStoragePolicyVersion: 2 },
    ]
    const newPhotoRecords: Array<{ storedPath: string }> = []

    for (const project of projects) {
      const spoolFiles = [
        { name: `portrait-${project.id}.JPG`, bytes: Buffer.from(`jpeg-${project.id}`) },
        { name: `portrait-${project.id}.NEF`, bytes: Buffer.from(`raw-${project.id}`) },
        { name: `group-${project.id}.JPG`, bytes: Buffer.from(`group-jpeg-${project.id}`) },
      ]
      const sources = spoolFiles.map(({ name, bytes }) => {
        const sourcePath = join(spoolDir, name)
        writeFileSync(sourcePath, bytes)
        return { sourcePath, bytes }
      })

      const personDir = getManagedPersonPhotoFolder(
        photosDir,
        project,
        'Class A',
        { firstName: 'Mina', lastName: 'Ali', generatedStudentId: `MINA${project.id}` },
      )
      const groupDir = getManagedGroupPhotoFolder(photosDir, project, 'Class A', 'Class Photo')
      const personStoredPaths = [
        join(personDir, `Mina_Ali_MINA${project.id}_portrait-${project.id}.JPG`),
        join(personDir, `Mina_Ali_MINA${project.id}_portrait-${project.id}.NEF`),
      ]
      const groupStoredPath = join(groupDir, `Class_A_Class_Photo_group-${project.id}.JPG`)

      for (const path of personStoredPaths) {
        assertManagedPhotoDestination(photosDir, path)
        mkdirSync(dirname(path), { recursive: true })
      }
      assertManagedPhotoDestination(photosDir, groupStoredPath)
      mkdirSync(groupDir, { recursive: true })
      copyFileSync(sources[0]!.sourcePath, personStoredPaths[0]!)
      copyFileSync(sources[1]!.sourcePath, personStoredPaths[1]!)
      await copyManagedCaptureFile(sources[2]!.sourcePath, groupStoredPath)
      newPhotoRecords.push(...personStoredPaths.map((storedPath) => ({ storedPath })), {
        storedPath: groupStoredPath,
      })

      for (const [index, storedPath] of [...personStoredPaths, groupStoredPath].entries()) {
        const source = sources[index]!
        assert.equal(isWithinPhotoRoot(photosDir, storedPath), true)
        assert.equal(
          createHash('sha256').update(readFileSync(storedPath)).digest('hex'),
          createHash('sha256').update(source.bytes).digest('hex'),
        )
        assert.equal(existsSync(source.sourcePath), true)
      }
    }

    assert.equal(newPhotoRecords.length, 6)
    assert.ok(newPhotoRecords.every((record) => isWithinPhotoRoot(photosDir, record.storedPath)))
    assert.ok(newPhotoRecords.every((record) => !record.storedPath.includes(`${join(root, 'MC School Studio', 'Jobs')}/`)))
    assert.equal(historicalRecord.filePath, historicalPath)
    assert.equal(
      createHash('sha256').update(readFileSync(historicalPath)).digest('hex'),
      historicalHash,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('relocateManagedPhotoFiles moves paired JPEG+RAW without duplicates and rolls back on DB error', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vc-relocate-'))
  try {
    const photosDir = join(root, 'PHOTOS')
    const sourceDir = join(photosDir, '202_Future School', 'Unassigned')
    const destDir = join(photosDir, '202_Future School', 'CE1A', 'Omar_Ajar_5108ABC')
    mkdirSync(sourceDir, { recursive: true })
    const jpgSource = join(sourceDir, 'DSC_0100.JPG')
    const rawSource = join(sourceDir, 'DSC_0100.NEF')
    writeFileSync(jpgSource, 'jpg-content')
    writeFileSync(rawSource, 'raw-content')

    const settings = new Map<string, string>()
    const fakeDb = {
      insert: () => ({
        values: (row: { key: string; value: string }) => ({
          run: () => { settings.set(row.key, row.value) },
        }),
      }),
      delete: () => ({
        where: () => ({
          run: () => { settings.clear() },
        }),
      }),
    } as unknown as Parameters<typeof relocateManagedPhotoFiles>[0]

    const desiredNames = new Map<string, string>([
      [resolve(jpgSource), 'Omar_Ajar_5108ABC_DSC_0100.JPG'],
      [resolve(rawSource), 'Omar_Ajar_5108ABC_DSC_0100.NEF'],
    ])

    const otherDir = join(photosDir, 'Second camera')
    mkdirSync(otherDir)
    const second = join(otherDir, 'DSC_0100.JPG')
    writeFileSync(second, 'different bytes')
    const batch = join(photosDir, 'Batch')
    await assert.rejects(relocateManagedPhotoFiles(fakeDb, photosDir, [jpgSource, second], batch, (paths) => {
      assert.equal(readFileSync(paths.get(jpgSource)!, 'utf8'), 'jpg-content')
      assert.equal(readFileSync(paths.get(second)!, 'utf8'), 'different bytes')
      throw new Error('simulated batch rollback')
    }), /simulated batch rollback/)
    assert.equal(readFileSync(second, 'utf8'), 'different bytes')
    assert.equal(readFileSync(jpgSource, 'utf8'), 'jpg-content')

    // First verify rollback when commit throws
    await assert.rejects(
      () => relocateManagedPhotoFiles(
        fakeDb,
        photosDir,
        [jpgSource, rawSource],
        destDir,
        () => { throw new Error('simulated db commit error') },
        desiredNames,
      ),
      /simulated db commit error/,
    )
    assert.equal(existsSync(jpgSource), true)
    assert.equal(existsSync(rawSource), true)
    assert.equal(existsSync(join(destDir, 'Omar_Ajar_5108ABC_DSC_0100.JPG')), false)
    assert.equal(settings.size, 0)

    // Now verify successful relocation
    let committedJournalKey = ''
    const pathMap = await relocateManagedPhotoFiles(
      fakeDb,
      photosDir,
      [jpgSource, rawSource],
      destDir,
      (_map, journalKey) => {
        committedJournalKey = journalKey
        settings.delete(journalKey)
      },
      desiredNames,
    )
    assert.ok(committedJournalKey.startsWith('managed_photo_move:'))
    assert.equal(settings.size, 0)
    assert.equal(existsSync(jpgSource), false)
    assert.equal(existsSync(rawSource), false)
    const movedJpg = pathMap.get(resolve(jpgSource))!
    const movedRaw = pathMap.get(resolve(rawSource))!
    assert.equal(movedJpg, join(destDir, 'Omar_Ajar_5108ABC_DSC_0100.JPG'))
    assert.equal(movedRaw, join(destDir, 'Omar_Ajar_5108ABC_DSC_0100.NEF'))
    assert.equal(readFileSync(movedJpg, 'utf8'), 'jpg-content')
    assert.equal(readFileSync(movedRaw, 'utf8'), 'raw-content')

    // Verify paths outside photosDir are rejected
    const outsideFile = join(root, 'outside.jpg')
    writeFileSync(outsideFile, 'outside')
    await assert.rejects(
      () => relocateManagedPhotoFiles(fakeDb, photosDir, [outsideFile], destDir, () => {}),
      /outside its managed photo folder/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('recoverManagedPhotoMoveJournals completes committed moves and reverses uncommitted moves', () => {
  const root = mkdtempSync(join(tmpdir(), 'vc-journal-'))
  try {
    const fromA = join(root, 'from', 'a.jpg')
    const toA = join(root, 'to', 'a.jpg')
    const fromB = join(root, 'from', 'b.jpg')
    const toB = join(root, 'to', 'b.jpg')
    mkdirSync(dirname(fromA), { recursive: true })
    mkdirSync(dirname(toB), { recursive: true })
    // Journal 1: DB committed toA, but file is still at fromA -> should finish move to toA
    writeFileSync(fromA, 'committed-file')
    // Journal 2: DB did NOT commit toB, but file was already moved to toB -> should reverse back to fromB
    writeFileSync(toB, 'uncommitted-file')

    const journals = new Map<string, string>([
      ['managed_photo_move:committed', JSON.stringify({ moves: [{ from: fromA, to: toA }] })],
      ['managed_photo_move:uncommitted', JSON.stringify({ moves: [{ from: fromB, to: toB }] })],
    ])
    const committedPaths = new Set([resolve(toA)])

    const sqlite = {
      pragma: () => [],
      exec: () => {},
      prepare: (sql: string) => ({
        all: (...params: unknown[]) => {
          if (sql.includes("key LIKE 'managed_photo_move:%'")) {
            return [...journals.entries()].map(([key, value]) => ({ key, value }))
          }
          const target = resolve(String(params[0] ?? ''))
          return [{ found: committedPaths.has(target) ? 1 : 0 }]
        },
        run: (...params: unknown[]) => {
          if (sql.startsWith('DELETE FROM settings')) journals.delete(String(params[0]))
        },
      }),
    }

    recoverManagedPhotoMoveJournals(sqlite, root)

    assert.equal(existsSync(fromA), false)
    assert.equal(existsSync(toA), true)
    assert.equal(readFileSync(toA, 'utf8'), 'committed-file')

    assert.equal(existsSync(toB), false)
    assert.equal(existsSync(fromB), true)
    assert.equal(readFileSync(fromB, 'utf8'), 'uncommitted-file')
    assert.equal(journals.size, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('ensureLegacyColumns defaults existing local projects to storage policy version 1', () => {
  const columns = new Map<string, Set<string>>([
    ['projects', new Set(['id', 'school_name'])],
    ['classes', new Set(['id', 'project_id', 'class_name'])],
    ['students', new Set(['id', 'project_id', 'class_id', 'first_name', 'last_name', 'generated_student_id'])],
    ['photos', new Set(['id', 'project_id', 'file_path'])],
  ])
  const statements: string[] = []
  ensureLegacyColumns({
    pragma: (source) => {
      const table = source.match(/^table_info\(([^)]+)\)$/)?.[1]
      return [...(columns.get(table ?? '') ?? [])].map((name) => ({ name }))
    },
    exec: (source) => {
      statements.push(source)
      const alter = source.match(/ALTER TABLE (\w+) ADD COLUMN (\w+)/)
      if (alter) columns.get(alter[1])?.add(alter[2])
    },
  })
  assert.equal(columns.get('projects')?.has('photo_storage_policy_version'), true)
  assert.ok(statements.some((s) => s.includes('ADD COLUMN photo_storage_policy_version INTEGER NOT NULL DEFAULT 1')))
})
