import assert from 'node:assert/strict'
import { eq } from 'drizzle-orm'
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import QRCode from 'qrcode'
import sharp from 'sharp'

test('fake card import keeps uncertain files safe and commits only reviewed portraits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'volume-capture-batch-qr-'))
  process.env.MC_SCHOOL_STUDIO_TEST_USER_DATA_DIR = join(root, 'user-data')
  process.env.MC_SCHOOL_STUDIO_TEST_HOME_DIR = join(root, 'home')
  process.env.MC_SCHOOL_STUDIO_TEST_CARD_DIR = join(root, 'camera-card')
  await mkdir(process.env.MC_SCHOOL_STUDIO_TEST_CARD_DIR, { recursive: true })

  let closeDbForTests
  try {
    const { ipcMain } = await import('electron')
    const { getDb, closeDbForTests: close } = await import('../src/main/db/index.ts')
    closeDbForTests = close
    const schema = await import('../src/main/db/schema.ts')
    const { registerBatchQrImportHandlers } = await import('../src/main/ipc/batchQrImport.ts')

    const db = getDb()
    const project = db.insert(schema.projectsTable)
      .values({ schoolName: 'Synthetic QA School', photoStoragePolicyVersion: 1 })
      .returning()
      .get()
    const classroom = db.insert(schema.classesTable)
      .values({ projectId: project.id, className: 'Synthetic Class' })
      .returning()
      .get()
    const studentA = db.insert(schema.studentsTable).values({
      projectId: project.id,
      classId: classroom.id,
      firstName: 'TestAva',
      lastName: 'Example',
      generatedStudentId: 'QA-STUDENT-A',
    }).returning().get()
    const studentB = db.insert(schema.studentsTable).values({
      projectId: project.id,
      classId: classroom.id,
      firstName: 'TestBen',
      lastName: 'Example',
      generatedStudentId: 'QA-STUDENT-B',
    }).returning().get()

    async function saveQr(fileName, studentId, firstName, wrongProject = false) {
      const payload = JSON.stringify({
        project: wrongProject ? 'Unrelated QA School' : 'Synthetic QA School',
        class: 'Synthetic Class',
        studentId,
        firstName,
        lastName: 'Example',
        captureFrame: fileName,
      })
      const png = await QRCode.toBuffer(payload, {
        width: 720,
        margin: 4,
        errorCorrectionLevel: 'H',
      })
      await sharp(png)
        .jpeg({ quality: 94 })
        .toFile(join(process.env.MC_SCHOOL_STUDIO_TEST_CARD_DIR, fileName))
    }

    async function savePortrait(fileName, variant) {
      const svg = `<svg width="1280" height="960" xmlns="http://www.w3.org/2000/svg">
        <defs><linearGradient id="g" x2="1" y2="1">
          <stop stop-color="hsl(${variant * 57},65%,35%)"/>
          <stop offset="1" stop-color="hsl(${variant * 57 + 90},70%,78%)"/>
        </linearGradient></defs>
        <rect width="1280" height="960" fill="url(#g)"/>
        <circle cx="${220 + variant * 70}" cy="310" r="175" fill="#fff" fill-opacity=".68"/>
        <path d="M100 860 Q640 ${350 + variant * 23} 1180 860Z" fill="#18212b" fill-opacity=".72"/>
        <path d="M80 120 H1200" stroke="#fff" stroke-width="12" opacity=".38"/>
      </svg>`
      await sharp(Buffer.from(svg))
        .jpeg({ quality: 88 })
        .toFile(join(process.env.MC_SCHOOL_STUDIO_TEST_CARD_DIR, fileName))
    }

    async function saveGroupScene(fileName) {
      const svg = `<svg width="1280" height="960" xmlns="http://www.w3.org/2000/svg">
        <rect width="1280" height="960" fill="#dce7f1"/>
        <path d="M0 760 Q640 400 1280 760 V960 H0Z" fill="#66758a"/>
        <g fill="#f7f0df">
          <circle cx="300" cy="350" r="100"/><circle cx="640" cy="300" r="110"/><circle cx="980" cy="360" r="95"/>
        </g>
        <g fill="#24384e">
          <path d="M120 850 Q150 500 300 500 Q450 500 480 850Z"/>
          <path d="M420 850 Q460 440 640 440 Q820 440 860 850Z"/>
          <path d="M800 850 Q830 510 980 510 Q1130 510 1160 850Z"/>
        </g>
      </svg>`
      await sharp(Buffer.from(svg))
        .jpeg({ quality: 88 })
        .toFile(join(process.env.MC_SCHOOL_STUDIO_TEST_CARD_DIR, fileName))
    }

    const cardDir = process.env.MC_SCHOOL_STUDIO_TEST_CARD_DIR
    await savePortrait('DSC_0000.JPG', 0)
    await saveQr('DSC_0001.JPG', 'QA-STUDENT-A', 'TestAva')
    await savePortrait('DSC_0002.JPG', 1)
    await writeFile(join(cardDir, 'DSC_0002.NEF'), Buffer.from('synthetic raw companion'))
    await savePortrait('DSC_0003.JPG', 2)
    await saveQr('DSC_0004.JPG', 'QA-STUDENT-B', 'TestBen')
    await savePortrait('DSC_0005.JPG', 3)
    await saveQr('DSC_0006.JPG', 'QA-STUDENT-A', 'TestAva')
    await savePortrait('DSC_0007.JPG', 4)
    await saveGroupScene('DSC_0008.JPG')
    await saveQr('DSC_0009.JPG', 'QA-STUDENT-B', 'TestBen', true)
    await savePortrait('DSC_0010.JPG', 5)
    await writeFile(join(cardDir, 'DSC_0008.NEF'), Buffer.from('synthetic group raw companion'))

    registerBatchQrImportHandlers()
    const sender = { isDestroyed: () => false, send: () => {} }
    async function invoke(channel, args) {
      const handler = ipcMain.handlers.get(channel)
      assert.ok(handler, `expected IPC handler ${channel}`)
      return handler({ sender }, args)
    }

    const { batchId } = await invoke('batchQrImport:scan', { projectId: project.id })
    const scanned = await invoke('batchQrImport:get', { projectId: project.id, batchId })
    const items = new Map(scanned.items.map((item) => [item.fileName, item]))
    assert.equal(scanned.totalFiles, 13)
    assert.ok(
      scanned.items.filter((item) => item.fileRole === 'JPEG').every((item) => item.previewUrl),
      'identified and unidentified JPEGs both receive previews',
    )
    assert.equal(
      scanned.items.filter((item) => item.isQrSlate && item.qrStatus === 'verified').length,
      3,
    )
    assert.equal(items.get('DSC_0000.JPG')?.studentId, null)
    assert.ok(items.get('DSC_0000.JPG')?.previewUrl)
    assert.equal(items.get('DSC_0002.JPG')?.studentId, studentA.id)
    assert.equal(items.get('DSC_0002.JPG')?.status, 'needs_review')
    assert.equal(items.get('DSC_0002.JPG')?.portraitConfirmed, false)
    assert.equal(items.get('DSC_0002.NEF')?.studentId, studentA.id)
    assert.equal(items.get('DSC_0002.NEF')?.portraitConfirmed, false)
    assert.equal(items.get('DSC_0010.JPG')?.studentId, null, 'a wrong-project QR clears the active assignment')
    assert.equal(items.get('DSC_0008.JPG')?.studentId, studentA.id)

    const sequenceA1 = items.get('DSC_0001.JPG')?.sequenceId
    const sequenceB = items.get('DSC_0004.JPG')?.sequenceId
    const sequenceA2 = items.get('DSC_0006.JPG')?.sequenceId
    assert.ok(sequenceA1 && sequenceB && sequenceA2)

    const afterSplit = await invoke('batchQrImport:splitBefore', {
      projectId: project.id,
      batchId,
      itemId: items.get('DSC_0003.JPG').id,
      studentId: studentB.id,
    })
    const splitSequence = afterSplit.items.find((item) => item.fileName === 'DSC_0003.JPG')?.sequenceId
    assert.ok(splitSequence && splitSequence !== sequenceA1)

    const afterMergeB = await invoke('batchQrImport:mergeSequences', {
      projectId: project.id,
      batchId,
      sequenceIds: [sequenceB, splitSequence],
      studentId: studentB.id,
    })
    assert.equal(afterMergeB.items.find((item) => item.fileName === 'DSC_0003.JPG')?.studentId, studentB.id)

    const afterMergeA = await invoke('batchQrImport:mergeSequences', {
      projectId: project.id,
      batchId,
      sequenceIds: [sequenceA1, sequenceA2],
      studentId: studentA.id,
    })
    assert.equal(afterMergeA.items.find((item) => item.fileName === 'DSC_0007.JPG')?.studentId, studentA.id)
    assert.equal(afterMergeA.items.find((item) => item.fileName === 'DSC_0008.JPG')?.status, 'needs_review')

    await invoke('batchQrImport:assignSequence', {
      projectId: project.id,
      batchId,
      sequenceId: sequenceA1,
      studentId: studentA.id,
    })
    await invoke('batchQrImport:setQrSlate', {
      projectId: project.id,
      batchId,
      itemId: items.get('DSC_0009.JPG').id,
      isQrSlate: true,
    })
    await invoke('batchQrImport:skipItem', {
      projectId: project.id,
      batchId,
      itemId: items.get('DSC_0000.JPG').id,
    })
    await invoke('batchQrImport:skipItem', {
      projectId: project.id,
      batchId,
      itemId: items.get('DSC_0010.JPG').id,
    })
    await invoke('batchQrImport:confirmPortrait', {
      projectId: project.id,
      batchId,
      itemId: items.get('DSC_0002.JPG').id,
    })
    await invoke('batchQrImport:confirmPortrait', {
      projectId: project.id,
      batchId,
      itemId: items.get('DSC_0005.JPG').id,
    })
    await invoke('batchQrImport:confirmPortrait', {
      projectId: project.id,
      batchId,
      itemId: items.get('DSC_0007.JPG').id,
    })
    const groupMarked = await invoke('batchQrImport:setGroupPhoto', {
      projectId: project.id,
      batchId,
      itemId: items.get('DSC_0008.JPG').id,
      isGroupPhoto: true,
    })
    assert.equal(groupMarked.items.find((item) => item.fileName === 'DSC_0008.JPG')?.status, 'group_photo')
    assert.equal(groupMarked.items.find((item) => item.fileName === 'DSC_0008.JPG')?.studentId, null)
    assert.equal(groupMarked.items.find((item) => item.fileName === 'DSC_0008.NEF')?.status, 'group_photo')
    assert.equal(groupMarked.groupPhotoCount, 1)
    await assert.rejects(
      invoke('batchQrImport:confirmPortrait', {
        projectId: project.id,
        batchId,
        itemId: items.get('DSC_0008.JPG').id,
      }),
      /Unmark this group photo/,
    )
    await assert.rejects(
      invoke('batchQrImport:assignItem', {
        projectId: project.id,
        batchId,
        itemId: items.get('DSC_0008.JPG').id,
        studentId: studentA.id,
      }),
      /Unmark this group photo/,
    )
    const groupUnmarked = await invoke('batchQrImport:setGroupPhoto', {
      projectId: project.id,
      batchId,
      itemId: items.get('DSC_0008.JPG').id,
      isGroupPhoto: false,
    })
    assert.equal(groupUnmarked.groupPhotoCount, 0)
    assert.equal(groupUnmarked.items.find((item) => item.fileName === 'DSC_0008.JPG')?.status, 'needs_review')
    assert.equal(groupUnmarked.items.find((item) => item.fileName === 'DSC_0008.JPG')?.studentId, null)
    await invoke('batchQrImport:setGroupPhoto', {
      projectId: project.id,
      batchId,
      itemId: items.get('DSC_0008.JPG').id,
      isGroupPhoto: true,
    })

    const result = await invoke('batchQrImport:commit', { projectId: project.id, batchId })
    assert.equal(result.imported, 4)
    assert.equal(result.needsReview, 1)
    const photos = db.select().from(schema.photosTable).all()
    const captures = db.select().from(schema.capturesTable).all()
    const imageFiles = db.select().from(schema.imageFilesTable).all()
    const events = db.select().from(schema.batchQrImportEventsTable)
      .where(eq(schema.batchQrImportEventsTable.batchId, batchId))
      .all()
    const batchRows = db.select().from(schema.batchQrImportItemsTable)
      .where(eq(schema.batchQrImportItemsTable.batchId, batchId))
      .all()
    const archivedSlates = batchRows.filter((row) => row.isQrSlate && row.archivePath && row.status === 'qr_slate')

    assert.equal(photos.length, 3, 'only individually confirmed student JPEG portraits become gallery records')
    assert.equal(captures.length, 3)
    assert.equal(imageFiles.length, 4, 'confirmed JPEG and RAW companions use the existing capture pipeline')
    assert.equal(imageFiles.filter((file) => file.fileRole === 'RAW').length, 1)
    assert.equal(archivedSlates.length, 4)
    assert.ok(photos.every((photo) => !/DSC_000[134689]/.test(photo.fileName)))
    assert.equal(batchRows.find((row) => row.fileName === 'DSC_0003.JPG')?.status, 'needs_review')
    assert.equal(batchRows.find((row) => row.fileName === 'DSC_0008.JPG')?.status, 'group_photo')
    assert.ok(events.some((event) => event.eventType === 'sequence_split'))
    assert.ok(events.some((event) => event.eventType === 'sequences_merged'))
    assert.ok(events.some((event) => event.eventType === 'manual_sequence_assignment'))
    assert.ok(events.some((event) => event.eventType === 'qr_slate_archived'))
    assert.ok(events.some((event) => event.eventType === 'individual_portrait_confirmed'))
    assert.ok(events.some((event) => event.eventType === 'group_photo_marked'))
    assert.ok(events.some((event) => event.eventType === 'process_interrupted') === false)

    const archivedPaths = archivedSlates.map((row) => row.archivePath)
    assert.ok(archivedPaths.every((path) => !photos.some((photo) => photo.filePath === path)))
    const managedFilesExist = await Promise.all(
      photos.map(async (photo) => (await stat(photo.filePath)).isFile()),
    )
    assert.ok(managedFilesExist.every(Boolean), 'imported originals exist in managed student storage')
    const managedPhotosRoot = join(
      process.env.MC_SCHOOL_STUDIO_TEST_HOME_DIR,
      'MC School Studio',
      'PHOTOS',
    )
    assert.ok(
      photos.every((photo) => photo.filePath.startsWith(`${managedPhotosRoot}/`)),
      'legacy-policy JPEG portraits use the managed PHOTOS root',
    )
    assert.ok(
      imageFiles.every((file) => file.storedPath.startsWith(`${managedPhotosRoot}/`)),
      'legacy-policy RAW companions also use the managed PHOTOS root',
    )
    assert.match(
      imageFiles.find((file) => file.fileRole === 'RAW').storedPath,
      /TestAva_Example_QA_STUDENT_A_DSC_0002\.NEF$/,
      'RAW retains the student name, generated ID, and camera filename',
    )
    assert.ok(photos.some(photo => photo.fileName === 'TestAva_Example_QA_STUDENT_A_DSC_0002.JPG'))
    const jpegOriginalsDirectory = join(
      process.env.MC_SCHOOL_STUDIO_TEST_HOME_DIR,
      'MC School Studio',
      'Jobs',
      `Synthetic QA School-${project.id}`,
      'Images',
      'JPEG',
      'Originals',
    )
    assert.deepEqual(
      await readdir(jpegOriginalsDirectory),
      [],
      'confirmed student JPEGs are not duplicated in project-level Originals',
    )
    const rawOriginalsDirectory = join(
      process.env.MC_SCHOOL_STUDIO_TEST_HOME_DIR,
      'MC School Studio',
      'Jobs',
      `Synthetic QA School-${project.id}`,
      'Images',
      'RAW',
      'Originals',
    )
    assert.deepEqual(
      await readdir(rawOriginalsDirectory),
      [],
      'confirmed RAW companions are not copied into project-level Originals',
    )

    const secondScan = await invoke('batchQrImport:scan', { projectId: project.id })
    const secondBatch = await invoke('batchQrImport:get', {
      projectId: project.id,
      batchId: secondScan.batchId,
    })
    assert.ok(secondBatch.items.filter((item) => item.status === 'duplicate').length >= 8)
    assert.equal(db.select().from(schema.photosTable).all().length, 3, 're-scan does not duplicate gallery records')

    closeDbForTests()
    let reopenedDb = getDb()
    assert.equal(
      (await invoke('batchQrImport:get', { projectId: project.id, batchId })).status,
      'partial',
      'partial batch state survives database reopen while unconfirmed portraits stay held',
    )

    const interruptedId = 'synthetic-restart-batch'
    reopenedDb.insert(schema.batchQrImportBatchesTable).values({
      id: interruptedId,
      projectId: project.id,
      sourceLabel: 'Synthetic interrupted batch',
      status: 'importing',
      totalFiles: 1,
      processedFiles: 0,
    }).run()
    closeDbForTests()
    reopenedDb = getDb()
    registerBatchQrImportHandlers()
    assert.equal(
      reopenedDb.select().from(schema.batchQrImportBatchesTable)
        .where(eq(schema.batchQrImportBatchesTable.id, interruptedId))
        .get()?.status,
      'interrupted',
    )
    assert.ok(reopenedDb.select().from(schema.batchQrImportEventsTable)
      .where(eq(schema.batchQrImportEventsTable.batchId, interruptedId))
      .all().some((event) => event.eventType === 'process_interrupted'))
  } finally {
    closeDbForTests?.()
    await rm(root, { recursive: true, force: true })
    delete process.env.MC_SCHOOL_STUDIO_TEST_USER_DATA_DIR
    delete process.env.MC_SCHOOL_STUDIO_TEST_HOME_DIR
    delete process.env.MC_SCHOOL_STUDIO_TEST_CARD_DIR
  }
})
