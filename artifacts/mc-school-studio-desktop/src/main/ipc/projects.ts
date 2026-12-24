import { ipcMain } from 'electron'
import { readFileSync, mkdirSync, rmSync } from 'fs'
import { randomBytes } from 'crypto'
import { dirname, join, relative, resolve, sep } from 'path'
import { eq, count, and, isNull, ne } from 'drizzle-orm'
import { getDb, getPhotosDir } from '../db'
import { projectsTable, classesTable, studentsTable, capturesTable, groupsTable, groupMembersTable, photosTable, imageFilesTable, groupCapturesTable, groupCaptureFilesTable, qrMarkersTable, settingsTable } from '../db/schema'
import {
  normalizeProjectType,
  type Project,
  type Class,
  type Student,
  type ImportResult,
  type CreateClassResult,
  type CreateStudentResult,
  type MoveStudentResult,
  type StudentGroup,
} from '../../shared/types'
import { safeProjectFolderName } from '../lib/retirement'
import {
  ensureProjectStorageLayout,
  getPhotoSystemLayout,
  getProjectStorageLayout,
} from '../lib/storageLayout'
import { formatStudentFolderName } from '../lib/photoFileNaming'
import {
  getManagedProjectPhotoRoot,
  shouldUseUnifiedPhotoStorage,
} from '../lib/projectPhotoStorage'
import { syncClassCloudIdentity, syncStudentCloudIdentity, getSetting, setSetting, waitForActiveUploads } from './upload'
import { getNewDefaultGroupMemberIds, serializeDefaultGroupRosterSnapshot } from '../lib/groupRoster'
import {
  migrateStudentFoldersAt,
  previewStudentFolderMigration,
} from '../lib/studentFolderMigration'
import { generateStudentQrCodes } from '../lib/studentQr'
import { stopProjectWatcher } from './watcher'
import { hasVerifiedRemoteProjectCopy } from '../lib/projectLifecycle'

function now() {
  return new Date().toISOString()
}

/** Create missing class defaults and add only newly seen students. */
export function reconcileDefaultGroups(projectId: number): void {
  const db = getDb()
  const classes = db.select().from(classesTable).where(eq(classesTable.projectId, projectId)).all()
  for (const cls of classes) {
    let group = db.select().from(groupsTable).where(and(
      eq(groupsTable.projectId, projectId),
      eq(groupsTable.classId, cls.id),
      eq(groupsTable.isDefaultClassGroup, true),
    )).get()
    if (!group) {
      group = db.insert(groupsTable).values({
        projectId, classId: cls.id, name: cls.className, isDefaultClassGroup: true,
      }).returning().get()
    } else if (group.name !== cls.className) {
      db.update(groupsTable).set({ name: cls.className, updatedAt: now() })
        .where(eq(groupsTable.id, group.id)).run()
    }
    const markerKey = `default_group_initialized:${group.id}`
    const marker = getSetting(markerKey)
    const members = db.select().from(groupMembersTable).where(eq(groupMembersTable.groupId, group.id)).all()
    const students = db.select().from(studentsTable).where(eq(studentsTable.classId, cls.id)).all()
    const snapshot = (marker ? marker.split(',') : []).map(Number).filter(Number.isFinite)
    const additions = getNewDefaultGroupMemberIds(
      members.map((member) => member.studentId),
      snapshot,
      students.map((student) => student.id),
      marker !== null,
    )
    for (const studentId of additions) {
      db.insert(groupMembersTable).values({ groupId: group.id, studentId }).onConflictDoNothing().run()
    }
    setSetting(markerKey, serializeDefaultGroupRosterSnapshot([...snapshot, ...students.map((student) => student.id)]))
  }
}

function toGroup(row: typeof groupsTable.$inferSelect, memberStudentIds: number[]): StudentGroup {
  return { ...row, memberStudentIds }
}

function generateUniqueLocalStudentId(projectId: number): string {
  const db = getDb()
  const existing = new Set(
    db.select({ id: studentsTable.generatedStudentId })
      .from(studentsTable)
      .where(eq(studentsTable.projectId, projectId))
      .all()
      .map((row) => row.id.normalize('NFKC').trim().toLocaleLowerCase()),
  )
  for (let attempt = 0; attempt < 1000; attempt++) {
    const candidate = randomBytes(8)
      .toString('base64url')
      .replace(/[^A-Z0-9]/gi, '')
      .slice(0, 7)
      .toUpperCase()
    if (candidate.length === 7 && !existing.has(candidate.toLocaleLowerCase())) return candidate
  }
  throw new Error('Could not generate a unique student code.')
}

function toStudent(
  student: typeof studentsTable.$inferSelect,
  className: string,
  photoCount = 0,
): Student {
  return {
    id: student.id,
    projectId: student.projectId,
    classId: student.classId,
    className,
    firstName: student.firstName,
    lastName: student.lastName,
    generatedStudentId: student.generatedStudentId,
    email: student.email,
    phone: student.phone,
    secondaryEmail: student.secondaryEmail,
    jobTitle: student.jobTitle,
    officeLocation: student.officeLocation,
    photoSession: student.photoSession,
    captureNotes: student.captureNotes,
    simpleQr: student.simpleQr,
    jsonQr: student.jsonQr,
    photoCount,
    createdAt: student.createdAt,
    updatedAt: student.updatedAt,
  }
}

async function moveLocalStudentsToClass(
  projectId: number,
  destination: typeof classesTable.$inferSelect,
  requestedStudentIds: number[],
): Promise<Student[]> {
  const db = getDb()
  const uniqueIds = [...new Set(requestedStudentIds)]
  if (uniqueIds.length === 0 || uniqueIds.length > 2_000) {
    throw new Error('Select between 1 and 2,000 students to move.')
  }
  const project = db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get()
  if (!project) throw new Error('Project not found.')
  const students = uniqueIds.map((studentId) => {
    const student = db.select().from(studentsTable).where(and(
      eq(studentsTable.id, studentId),
      eq(studentsTable.projectId, projectId),
    )).get()
    if (!student) throw new Error('One or more selected students are not in this project.')
    return student
  }).filter((student) => student.classId !== destination.id)
  if (students.length === 0) throw new Error('All selected students are already in this class or group.')

  const qrUpdates: Array<{ studentId: number; classId: number; qrCodes: Awaited<ReturnType<typeof generateStudentQrCodes>> }> = []
  for (let index = 0; index < students.length; index += 40) {
    const batch = students.slice(index, index + 40)
    const generated = await Promise.all(batch.map(async (student) => ({
      studentId: student.id,
      classId: student.classId,
      qrCodes: await generateStudentQrCodes({
        projectName: project.schoolName,
        className: destination.className,
        firstName: student.firstName,
        lastName: student.lastName,
        studentId: student.generatedStudentId,
      }),
    })))
    qrUpdates.push(...generated)
  }

  const timestamp = now()
  db.transaction((tx) => {
    for (const item of qrUpdates) {
      tx.update(studentsTable)
        .set({
          classId: destination.id,
          classSyncPending: true,
          ...item.qrCodes,
          updatedAt: timestamp,
        })
        .where(eq(studentsTable.id, item.studentId)).run()
      tx.update(capturesTable)
        .set({ classId: destination.id, updatedAt: timestamp })
        .where(and(
          eq(capturesTable.projectId, projectId),
          eq(capturesTable.studentId, item.studentId),
        )).run()
      const sourceDefaultGroup = tx.select().from(groupsTable).where(and(
        eq(groupsTable.projectId, projectId),
        eq(groupsTable.classId, item.classId),
        eq(groupsTable.isDefaultClassGroup, true),
      )).get()
      if (sourceDefaultGroup) {
        const previousMembership = tx.select().from(groupMembersTable).where(and(
          eq(groupMembersTable.groupId, sourceDefaultGroup.id),
          eq(groupMembersTable.studentId, item.studentId),
        )).get()
        tx.delete(groupMembersTable).where(and(
          eq(groupMembersTable.groupId, sourceDefaultGroup.id),
          eq(groupMembersTable.studentId, item.studentId),
        )).run()
        if (previousMembership) {
          const markerKey = `default_group_initialized:${sourceDefaultGroup.id}`
          const marker = tx.select().from(settingsTable).where(eq(settingsTable.key, markerKey)).get()
          if (marker) {
            const remainingSnapshot = marker.value.split(',').map(Number).filter((id) =>
              Number.isFinite(id) && id !== item.studentId)
            tx.update(settingsTable)
              .set({ value: serializeDefaultGroupRosterSnapshot(remainingSnapshot) })
              .where(eq(settingsTable.key, markerKey)).run()
          }
        }
      }
    }
  })
  prepareProjectFolders(db, projectId)
  reconcileDefaultGroups(projectId)
  return qrUpdates.map((item) => {
    const student = db.select().from(studentsTable).where(eq(studentsTable.id, item.studentId)).get()
    if (!student) throw new Error('A moved student could not be loaded.')
    return toStudent(student, destination.className)
  })
}

function enrichProject(
  p: typeof projectsTable.$inferSelect,
  classCount: number,
  studentCount: number,
  photoCount: number,
): Project {
  return {
    id: p.id,
    projectType: normalizeProjectType(p.projectType),
    schoolName: p.schoolName,
    photoDate: p.photoDate,
    address: p.address,
    contactName: p.contactName,
    contactEmail: p.contactEmail,
    contactPhone: p.contactPhone,
    notes: p.notes,
    watchFolder: p.watchFolder,
    finishedAt: p.finishedAt,
    syncStatus: p.syncStatus,
    syncCompletedFiles: p.syncCompletedFiles,
    syncTotalFiles: p.syncTotalFiles,
    syncFailedFiles: p.syncFailedFiles,
    syncError: p.syncError,
    archivedAt: p.archivedAt,
    localFilesDeletedAt: p.localFilesDeletedAt,
    classCount,
    studentCount,
    photoCount,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  }
}

export function prepareProjectFolders(
  projectDb: ReturnType<typeof getDb>,
  projectId: number,
): void {
  const project = projectDb.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get()
  if (!project) return

  const projectDir = getManagedProjectPhotoRoot(getPhotosDir(), project)
  mkdirSync(projectDir, { recursive: true })

  const classes = projectDb.select().from(classesTable).where(eq(classesTable.projectId, projectId)).all()
  for (const cls of classes) {
    const classDir = join(projectDir, safeProjectFolderName(cls.className))
    mkdirSync(classDir, { recursive: true })

    const students = projectDb.select().from(studentsTable).where(eq(studentsTable.classId, cls.id)).all()
    for (const student of students) {
      mkdirSync(
        join(
          classDir,
          safeProjectFolderName(formatStudentFolderName(
            student.firstName,
            student.lastName,
            student.generatedStudentId,
          )),
        ),
        { recursive: true },
      )
    }
  }

  if (project.photoStoragePolicyVersion === 2) return
  ensureProjectStorageLayout(
    getProjectStorageLayout(
      getPhotoSystemLayout(dirname(getPhotosDir())),
      project.id,
      project.schoolName,
    ),
  )
}

export function registerProjectHandlers() {
  const db = getDb()

  ipcMain.handle('projects:list', async (): Promise<Project[]> => {
    const projects = db.select().from(projectsTable).orderBy(projectsTable.updatedAt).all()
    return projects.map((p) => {
      const [{ classCount }] = db
        .select({ classCount: count() })
        .from(classesTable)
        .where(eq(classesTable.projectId, p.id))
        .all()
      const [{ studentCount }] = db
        .select({ studentCount: count() })
        .from(studentsTable)
        .where(eq(studentsTable.projectId, p.id))
        .all()
      const [{ photoCount }] = db
        .select({ photoCount: count() })
        .from(capturesTable)
        .where(and(eq(capturesTable.projectId, p.id), isNull(capturesTable.groupId)))
        .all()
      return enrichProject(p, classCount, studentCount, photoCount)
    })
  })

  ipcMain.handle('projects:setArchived', async (_e, { projectId, archived }: { projectId: number; archived: boolean }) => {
    const project = db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get()
    if (!project) throw new Error('Project not found')
    if (project.localFilesDeletedAt) throw new Error('Deleted local projects cannot be archived.')
    db.update(projectsTable)
      .set({ archivedAt: archived ? now() : null, updatedAt: now() })
      .where(eq(projectsTable.id, projectId))
      .run()
  })

  ipcMain.handle('projects:deleteLocalFiles', async (_e, { projectId, confirmed }: { projectId: number; confirmed: boolean }) => {
    if (confirmed !== true) throw new Error('Confirmation is required.')
    let project = db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get()
    if (!project) throw new Error('Project not found')
    const safeToDelete = hasVerifiedRemoteProjectCopy
    if (!safeToDelete(project)) throw new Error('Local photos can only be removed after verified cloud sync.')
    if (project.localFilesDeletedAt) return

    await stopProjectWatcher(projectId, { drain: true, clearTarget: true })
    await waitForActiveUploads()
    project = db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get()
    if (!safeToDelete(project)) throw new Error('Cloud sync is no longer verified; no local photos were removed.')

    const managedPhotos = resolve(getPhotosDir())
    const projectStorage = getProjectStorageLayout(
      getPhotoSystemLayout(dirname(managedPhotos)),
      project.id,
      project.schoolName,
    )
    const safeManagedPath = (root: string, candidate: string) => {
      const rel = relative(resolve(root), resolve(candidate))
      return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`)
    }
    const paths = new Set<string>()
    for (const row of db.select({ path: photosTable.filePath }).from(photosTable).where(eq(photosTable.projectId, projectId)).all()) paths.add(row.path)
    for (const row of db.select({ path: imageFilesTable.storedPath }).from(imageFilesTable)
      .innerJoin(capturesTable, eq(imageFilesTable.captureId, capturesTable.id))
      .where(eq(capturesTable.projectId, projectId)).all()) paths.add(row.path)
    for (const row of db.select({ path: groupCaptureFilesTable.storedPath }).from(groupCaptureFilesTable)
      .innerJoin(groupCapturesTable, eq(groupCaptureFilesTable.captureId, groupCapturesTable.id))
      .where(eq(groupCapturesTable.projectId, projectId)).all()) paths.add(row.path)
    for (const row of db.select({ path: qrMarkersTable.filePath }).from(qrMarkersTable).where(eq(qrMarkersTable.projectId, projectId)).all()) paths.add(row.path)

    const pathsUsedElsewhere = new Set<string>()
    for (const row of db.select({ path: photosTable.filePath }).from(photosTable).where(ne(photosTable.projectId, projectId)).all()) pathsUsedElsewhere.add(row.path)
    for (const row of db.select({ path: imageFilesTable.storedPath }).from(imageFilesTable)
      .innerJoin(capturesTable, eq(imageFilesTable.captureId, capturesTable.id))
      .where(ne(capturesTable.projectId, projectId)).all()) pathsUsedElsewhere.add(row.path)
    for (const row of db.select({ path: groupCaptureFilesTable.storedPath }).from(groupCaptureFilesTable)
      .innerJoin(groupCapturesTable, eq(groupCaptureFilesTable.captureId, groupCapturesTable.id))
      .where(ne(groupCapturesTable.projectId, projectId)).all()) pathsUsedElsewhere.add(row.path)
    for (const row of db.select({ path: qrMarkersTable.filePath }).from(qrMarkersTable).where(ne(qrMarkersTable.projectId, projectId)).all()) pathsUsedElsewhere.add(row.path)

    for (const path of paths) {
      if (!pathsUsedElsewhere.has(path) && (safeManagedPath(managedPhotos, path) || safeManagedPath(projectStorage.images, path))) {
        rmSync(path, { force: true })
      }
    }
    for (const directory of [
      projectStorage.jpegOriginals,
      projectStorage.jpegPreviews,
      projectStorage.jpegThumbnails,
      projectStorage.rawOriginals,
    ]) rmSync(directory, { recursive: true, force: true })

    db.update(projectsTable)
      .set({ localFilesDeletedAt: now(), updatedAt: now() })
      .where(eq(projectsTable.id, projectId))
      .run()
  })

  ipcMain.handle('projects:get', async (_e, { projectId }: { projectId: number }): Promise<Project | null> => {
    const [p] = db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).all()
    if (!p || p.localFilesDeletedAt) return null
    const [{ classCount }] = db.select({ classCount: count() }).from(classesTable).where(eq(classesTable.projectId, p.id)).all()
    const [{ studentCount }] = db.select({ studentCount: count() }).from(studentsTable).where(eq(studentsTable.projectId, p.id)).all()
    const [{ photoCount }] = db
      .select({ photoCount: count() })
      .from(capturesTable)
      .where(and(eq(capturesTable.projectId, p.id), isNull(capturesTable.groupId)))
      .all()
    prepareProjectFolders(db, projectId)
    reconcileDefaultGroups(projectId)
    return enrichProject(p, classCount, studentCount, photoCount)
  })

  ipcMain.handle(
    'projects:setWatchFolder',
    async (_e, { projectId, folderPath }: { projectId: number; folderPath: string }) => {
      db.update(projectsTable)
        .set({ watchFolder: folderPath, updatedAt: now() })
        .where(eq(projectsTable.id, projectId))
        .run()
    },
  )

  ipcMain.handle('projects:previewFolderMigration', async (
    _e,
    { projectId }: { projectId: number },
  ) => {
    const project = db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get()
    if (!project) throw new Error(`Project ${projectId} not found`)
    const classes = db.select().from(classesTable).where(eq(classesTable.projectId, projectId)).all()
    const students = db.select().from(studentsTable).where(eq(studentsTable.projectId, projectId)).all()
    return previewStudentFolderMigration({
      projectId,
      photosDir: getPhotosDir(),
      project,
      classes,
      students,
    })
  })

  ipcMain.handle('projects:migrateFolderMigration', async (
    _e,
    { projectId, confirmed }: { projectId: number; confirmed: boolean },
  ) => {
    if (confirmed !== true) throw new Error('Folder migration requires explicit confirmation.')
    return migrateStudentFoldersAt(db, projectId, getPhotosDir())
  })

  ipcMain.handle('projects:import', async (_e, { filePath }: { filePath: string }): Promise<ImportResult> => {
    const raw = readFileSync(filePath, 'utf-8')
    const bundle = JSON.parse(raw)
    const { project: p, classes, students, groups = [], groupMembers = [] } = bundle

    const projectType = normalizeProjectType(p.projectType)
    const localProjects = db.select().from(projectsTable).all()
    const existing = localProjects.find((project) => Number.isInteger(p.id) && project.cloudId === p.id)
      ?? localProjects.find((project) =>
        project.cloudId === null
        && project.schoolName === p.schoolName
        && normalizeProjectType(project.projectType) === projectType)

    let projectId: number
    if (existing) {
      db.update(projectsTable)
        .set({
          cloudId: Number.isInteger(p.id) ? p.id : existing.cloudId,
          projectType,
          schoolName: p.schoolName,
          photoDate: p.photoDate ?? null,
          address: p.address ?? null,
          contactName: p.contactName ?? null,
          contactEmail: p.contactEmail ?? null,
          contactPhone: p.contactPhone ?? null,
          notes: p.notes ?? null,
          photoStoragePolicyVersion: existing.photoStoragePolicyVersion,
          createdAt: p.createdAt ?? existing.createdAt,
          updatedAt: now(),
        })
        .where(eq(projectsTable.id, existing.id))
        .run()
      projectId = existing.id
      // Clear and re-import classes/students
      db.delete(classesTable).where(eq(classesTable.projectId, projectId)).run()
    } else {
      const result = db
        .insert(projectsTable)
        .values({
          cloudId: Number.isInteger(p.id) ? p.id : null,
          projectType,
          schoolName: p.schoolName,
          photoDate: p.photoDate ?? null,
          address: p.address ?? null,
          contactName: p.contactName ?? null,
          contactEmail: p.contactEmail ?? null,
          contactPhone: p.contactPhone ?? null,
          notes: p.notes ?? null,
          createdAt: p.createdAt ?? now(),
          photoStoragePolicyVersion: shouldUseUnifiedPhotoStorage(p.createdAt) ? 2 : 1,
          updatedAt: now(),
        })
        .returning()
        .get()
      projectId = result.id
    }

    const classIdMap = new Map<number, number>()
    for (const cls of classes) {
      const result = db
        .insert(classesTable)
        .values({
          cloudId: Number.isInteger(cls.id) ? cls.id : null,
          projectId,
          className: cls.className,
          createdAt: cls.createdAt ?? now(),
          updatedAt: cls.updatedAt ?? now(),
        })
        .returning()
        .get()
      classIdMap.set(cls.id, result.id)
    }

    let studentsImported = 0
    for (const stu of students) {
      const localClassId = classIdMap.get(stu.classId)
      if (!localClassId) continue
      db.insert(studentsTable)
        .values({
          cloudId: Number.isInteger(stu.id) ? stu.id : null,
          projectId,
          classId: localClassId,
          firstName: stu.firstName,
          lastName: stu.lastName,
          generatedStudentId: stu.generatedStudentId,
          email: stu.email ?? null,
          phone: stu.phone ?? null,
          secondaryEmail: stu.secondaryEmail ?? null,
          jobTitle: stu.jobTitle ?? null,
          officeLocation: stu.officeLocation ?? null,
          photoSession: stu.photoSession ?? null,
          captureNotes: stu.captureNotes ?? null,
          simpleQr: stu.simpleQr ?? null,
          jsonQr: stu.jsonQr ?? null,
          createdAt: stu.createdAt ?? now(),
          updatedAt: stu.updatedAt ?? now(),
        })
        .run()
      studentsImported++
    }
    reconcileDefaultGroups(projectId)
    for (const group of groups as Array<{ id?: number; classId?: number | null; name: string; isDefaultClassGroup?: boolean; memberStudentIds?: number[] }>) {
      const classId = group.classId == null ? null : classIdMap.get(group.classId) ?? null
      const existingGroup = Number.isInteger(group.id)
        ? db.select().from(groupsTable).where(and(eq(groupsTable.projectId, projectId), eq(groupsTable.cloudId, group.id))).get()
        : undefined
      const defaultByClass = group.isDefaultClassGroup
        ? db.select().from(groupsTable).where(and(eq(groupsTable.projectId, projectId), eq(groupsTable.classId, classId), eq(groupsTable.isDefaultClassGroup, true))).get()
        : undefined
      const local = existingGroup ?? defaultByClass ?? db.insert(groupsTable).values({
        cloudId: Number.isInteger(group.id) ? group.id : null,
        projectId, classId, name: group.name, isDefaultClassGroup: Boolean(group.isDefaultClassGroup),
      }).returning().get()
      if (existingGroup || defaultByClass) {
        db.update(groupsTable).set({
          ...(Number.isInteger(group.id) ? { cloudId: group.id } : {}),
          classId, name: group.name, isDefaultClassGroup: Boolean(group.isDefaultClassGroup), updatedAt: now(),
        }).where(eq(groupsTable.id, local.id)).run()
      }
      const memberIds = [
        ...(group.memberStudentIds ?? []),
        ...(groupMembers as Array<{ groupId: number; studentId: number }>)
          .filter((item) => item.groupId === group.id).map((item) => item.studentId),
      ]
      for (const studentId of [...new Set(memberIds)]) {
        const student = db.select().from(studentsTable).where(and(eq(studentsTable.projectId, projectId), eq(studentsTable.cloudId, studentId))).get()
        if (student) db.insert(groupMembersTable).values({ groupId: local.id, studentId: student.id }).onConflictDoNothing().run()
      }
    }

    const proj = db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get()!
    prepareProjectFolders(db, projectId)
    reconcileDefaultGroups(projectId)
    return {
      project: enrichProject(proj, classes.length, studentsImported, 0),
      classesImported: classes.length,
      studentsImported,
    }
  })

  ipcMain.handle('groups:list', async (_e, { projectId, classId }: { projectId: number; classId?: number }): Promise<StudentGroup[]> => {
    reconcileDefaultGroups(projectId)
    const rows = db.select().from(groupsTable).where(eq(groupsTable.projectId, projectId)).all()
      .filter((group) => classId === undefined || group.classId === classId)
    return rows.map((group) => toGroup(group, db.select({ studentId: groupMembersTable.studentId })
      .from(groupMembersTable).where(eq(groupMembersTable.groupId, group.id)).all().map((member) => member.studentId)))
  })

  ipcMain.handle('groups:create', async (_e, input: {
    projectId: number; classId?: number | null; name: string; memberStudentIds?: number[]
  }): Promise<StudentGroup> => {
    const project = db.select().from(projectsTable).where(eq(projectsTable.id, input.projectId)).get()
    if (project?.finishedAt) throw new Error('This project is finished and its groups can no longer be changed.')
    const name = input.name.trim()
    if (!name) throw new Error('Group name is required.')
    const group = db.insert(groupsTable).values({
      projectId: input.projectId, classId: input.classId ?? null, name, isDefaultClassGroup: false,
      membershipDirty: true,
    }).returning().get()
    for (const studentId of input.memberStudentIds ?? []) {
      db.insert(groupMembersTable).values({ groupId: group.id, studentId }).onConflictDoNothing().run()
    }
    return toGroup(group, input.memberStudentIds ?? [])
  })

  ipcMain.handle('groups:update', async (_e, input: {
    projectId: number; groupId: number; name?: string; memberStudentIds?: number[]
  }): Promise<StudentGroup> => {
    const group = db.select().from(groupsTable).where(and(
      eq(groupsTable.id, input.groupId), eq(groupsTable.projectId, input.projectId),
    )).get()
    if (!group) throw new Error('Group not found.')
    const project = db.select().from(projectsTable).where(eq(projectsTable.id, input.projectId)).get()
    if (project?.finishedAt) throw new Error('This project is finished and its groups can no longer be changed.')
    if (group.isDefaultClassGroup && input.name !== undefined && input.name.trim() !== group.name) {
      throw new Error('The default class group cannot be renamed.')
    }
    const updated = input.name === undefined ? group : db.update(groupsTable)
      .set({ name: input.name.trim(), membershipDirty: true, updatedAt: now() }).where(eq(groupsTable.id, group.id)).returning().get()
    if (input.memberStudentIds) {
      db.delete(groupMembersTable).where(eq(groupMembersTable.groupId, group.id)).run()
      for (const studentId of input.memberStudentIds) {
        db.insert(groupMembersTable).values({ groupId: group.id, studentId }).onConflictDoNothing().run()
      }
      db.update(groupsTable).set({ membershipDirty: true, updatedAt: now() }).where(eq(groupsTable.id, group.id)).run()
    }
    const members = db.select({ studentId: groupMembersTable.studentId }).from(groupMembersTable)
      .where(eq(groupMembersTable.groupId, group.id)).all().map((member) => member.studentId)
    return toGroup(updated, members)
  })

  ipcMain.handle('groups:delete', async (_e, { projectId, groupId }: { projectId: number; groupId: number }) => {
    const group = db.select().from(groupsTable).where(and(eq(groupsTable.id, groupId), eq(groupsTable.projectId, projectId))).get()
    if (!group) throw new Error('Group not found.')
    const project = db.select().from(projectsTable).where(eq(projectsTable.id, projectId)).get()
    if (project?.finishedAt) throw new Error('This project is finished and its groups can no longer be changed.')
    if (group.isDefaultClassGroup) throw new Error('The default class group cannot be deleted.')
    db.delete(groupsTable).where(eq(groupsTable.id, groupId)).run()
  })

  // Classes
  ipcMain.handle('classes:list', async (_e, { projectId }: { projectId: number }): Promise<Class[]> => {
    const rows = db
      .select()
      .from(classesTable)
      .where(eq(classesTable.projectId, projectId))
      .orderBy(classesTable.className)
      .all()

    const studentCounts = new Map(
      db
        .select({ classId: studentsTable.classId, studentCount: count() })
        .from(studentsTable)
        .where(eq(studentsTable.projectId, projectId))
        .groupBy(studentsTable.classId)
        .all()
        .map(({ classId, studentCount }) => [classId, studentCount]),
    )

    return rows.map((c) => ({
        id: c.id,
        projectId: c.projectId,
        className: c.className,
        studentCount: studentCounts.get(c.id) ?? 0,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      }))
  })

  ipcMain.handle(
    'classes:create',
    async (_e, input: { projectId: number; className: string }): Promise<CreateClassResult> => {
      const className = input.className.trim()
      if (!className || className.length > 120) {
        throw new Error('Enter a class or group name (maximum 120 characters).')
      }

      const project = db.select().from(projectsTable).where(eq(projectsTable.id, input.projectId)).get()
      if (!project) throw new Error('Project not found.')
      if (project.finishedAt) throw new Error('This project is finished and its roster can no longer be changed.')

      const timestamp = now()
      const created = db.insert(classesTable).values({
        projectId: input.projectId,
        className,
        createdAt: timestamp,
        updatedAt: timestamp,
      }).returning().get()

      prepareProjectFolders(db, input.projectId)
      reconcileDefaultGroups(input.projectId)
      const sync = await syncClassCloudIdentity(input.projectId, created.id)
      const refreshed = db.select().from(classesTable).where(eq(classesTable.id, created.id)).get() ?? created
      const studentCount = db
        .select({ studentCount: count() })
        .from(studentsTable)
        .where(eq(studentsTable.classId, created.id))
        .get()?.studentCount ?? 0
      return {
        class: {
          id: refreshed.id,
          projectId: refreshed.projectId,
          className: refreshed.className,
          studentCount,
          createdAt: refreshed.createdAt,
          updatedAt: refreshed.updatedAt,
        },
        cloudSynced: sync.synced,
        ...(sync.error ? { syncError: sync.error } : {}),
      }
    },
  )

  ipcMain.handle(
    'classes:rename',
    async (
      _e,
      input: { projectId: number; classId: number; className: string },
    ) => {
      const className = input.className.normalize('NFKC').trim()
      if (!className || className.length > 120) {
        throw new Error('Enter a class or group name (maximum 120 characters).')
      }
      const project = db.select().from(projectsTable).where(eq(projectsTable.id, input.projectId)).get()
      if (!project) throw new Error('Project not found.')
      if (project.finishedAt) throw new Error('This project is finished and its roster can no longer be changed.')
      const cls = db.select().from(classesTable).where(and(
        eq(classesTable.id, input.classId),
        eq(classesTable.projectId, input.projectId),
      )).get()
      if (!cls) throw new Error('Class or group not found in this project.')
      const duplicate = db.select().from(classesTable).where(and(
        eq(classesTable.projectId, input.projectId),
        ne(classesTable.id, cls.id),
      )).all().some((candidate) =>
        candidate.className.normalize('NFKC').trim().toLocaleLowerCase()
          === className.toLocaleLowerCase())
      if (duplicate) throw new Error('Another class or group already has that name.')
      if (className === cls.className) {
        const sync = await syncClassCloudIdentity(input.projectId, cls.id)
        const refreshed = db.select().from(classesTable).where(eq(classesTable.id, cls.id)).get() ?? cls
        const studentCount = db.select({ studentCount: count() }).from(studentsTable)
          .where(eq(studentsTable.classId, cls.id)).get()?.studentCount ?? 0
        return {
          class: {
            id: refreshed.id,
            projectId: refreshed.projectId,
            className: refreshed.className,
            studentCount,
            createdAt: refreshed.createdAt,
            updatedAt: refreshed.updatedAt,
          },
          cloudSynced: sync.synced,
          ...(sync.error ? { syncError: sync.error } : {}),
        }
      }

      const students = db.select().from(studentsTable).where(eq(studentsTable.classId, cls.id)).all()
      const qrUpdates: Array<{ studentId: number; qrCodes: Awaited<ReturnType<typeof generateStudentQrCodes>> }> = []
      for (let index = 0; index < students.length; index += 40) {
        const batch = students.slice(index, index + 40)
        qrUpdates.push(...await Promise.all(batch.map(async (student) => ({
          studentId: student.id,
          qrCodes: await generateStudentQrCodes({
            projectName: project.schoolName,
            className,
            firstName: student.firstName,
            lastName: student.lastName,
            studentId: student.generatedStudentId,
          }),
        }))))
      }
      const timestamp = now()
      db.transaction((tx) => {
        tx.update(classesTable)
          .set({ className, nameSyncPending: true, updatedAt: timestamp })
          .where(eq(classesTable.id, cls.id)).run()
        for (const { studentId, qrCodes } of qrUpdates) {
          tx.update(studentsTable).set({ ...qrCodes, updatedAt: timestamp })
            .where(eq(studentsTable.id, studentId)).run()
        }
        tx.update(groupsTable)
          .set({ name: className, updatedAt: timestamp })
          .where(and(
            eq(groupsTable.projectId, input.projectId),
            eq(groupsTable.classId, cls.id),
            eq(groupsTable.isDefaultClassGroup, true),
          )).run()
      })
      prepareProjectFolders(db, input.projectId)
      const sync = await syncClassCloudIdentity(input.projectId, cls.id)
      const refreshed = db.select().from(classesTable).where(eq(classesTable.id, cls.id)).get()
      if (!refreshed) throw new Error('The renamed class could not be loaded.')
      const studentCount = db.select({ studentCount: count() }).from(studentsTable)
        .where(eq(studentsTable.classId, cls.id)).get()?.studentCount ?? 0
      return {
        class: {
          id: refreshed.id,
          projectId: refreshed.projectId,
          className: refreshed.className,
          studentCount,
          createdAt: refreshed.createdAt,
          updatedAt: refreshed.updatedAt,
        },
        cloudSynced: sync.synced,
        ...(sync.error ? { syncError: sync.error } : {}),
      }
    },
  )

  // Students
  ipcMain.handle(
    'students:create',
    async (
      _e,
      input: {
        projectId: number
        classId: number
        firstName: string
        lastName: string
        generatedStudentId?: string
        email?: string
      },
    ): Promise<CreateStudentResult> => {
      const firstName = input.firstName.trim()
      const lastName = input.lastName.trim()
      if (!firstName || !lastName || firstName.length > 100 || lastName.length > 100) {
        throw new Error('Enter a first and last name (maximum 100 characters each).')
      }
      const email = input.email?.normalize('NFKC').trim() ?? ''
      if (email.length > 254 || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
        throw new Error('Enter a valid email address (maximum 254 characters).')
      }
      const requestedStudentId = input.generatedStudentId?.normalize('NFKC').trim() ?? ''
      if (requestedStudentId && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(requestedStudentId)) {
        throw new Error('Use letters, numbers, hyphens, or underscores for the capture ID (maximum 100 characters).')
      }

      const project = db.select().from(projectsTable).where(eq(projectsTable.id, input.projectId)).get()
      if (!project) throw new Error('Project not found.')
      if (project.finishedAt) throw new Error('This project is finished and its roster can no longer be changed.')

      const cls = db
        .select()
        .from(classesTable)
        .where(and(eq(classesTable.id, input.classId), eq(classesTable.projectId, input.projectId)))
        .get()
      if (!cls) throw new Error('Choose a class from this project.')

      const timestamp = now()
      const existingIds = new Set(
        db.select({ id: studentsTable.generatedStudentId })
          .from(studentsTable)
          .where(eq(studentsTable.projectId, input.projectId))
          .all()
          .map((row) => row.id.normalize('NFKC').trim().toLocaleLowerCase()),
      )
      if (requestedStudentId && existingIds.has(requestedStudentId.toLocaleLowerCase())) {
        throw new Error('That capture ID is already used in this project.')
      }
      const generatedStudentId = requestedStudentId || generateUniqueLocalStudentId(input.projectId)
      const qrCodes = await generateStudentQrCodes({
        projectName: project.schoolName,
        className: cls.className,
        firstName,
        lastName,
        studentId: generatedStudentId,
      })
      const student = db.insert(studentsTable).values({
        projectId: input.projectId,
        classId: input.classId,
        firstName,
        lastName,
        generatedStudentId,
        email: email || null,
        ...qrCodes,
        createdAt: timestamp,
        updatedAt: timestamp,
      }).returning().get()

      prepareProjectFolders(db, input.projectId)
      reconcileDefaultGroups(input.projectId)
      const sync = await syncStudentCloudIdentity(input.projectId, student.id)
      const refreshed = db.select().from(studentsTable).where(eq(studentsTable.id, student.id)).get() ?? student
      return {
        student: toStudent(refreshed, cls.className),
        cloudSynced: sync.synced,
        ...(sync.error ? { syncError: sync.error } : {}),
      }
    },
  )

  ipcMain.handle(
    'students:ensureQr',
    async (
      _e,
      input: { projectId: number; studentId: number },
    ): Promise<Student> => {
      const student = db.select().from(studentsTable).where(and(
        eq(studentsTable.id, input.studentId),
        eq(studentsTable.projectId, input.projectId),
      )).get()
      if (!student) throw new Error('Employee not found in this project.')
      if (student.simpleQr && student.jsonQr) {
        const cls = db.select().from(classesTable).where(eq(classesTable.id, student.classId)).get()
        return toStudent(student, cls?.className ?? '')
      }

      const project = db.select().from(projectsTable).where(eq(projectsTable.id, input.projectId)).get()
      if (!project) throw new Error('Project not found.')
      const cls = db.select().from(classesTable).where(and(
        eq(classesTable.id, student.classId),
        eq(classesTable.projectId, input.projectId),
      )).get()
      if (!cls) throw new Error('The employee’s department is missing from this project.')

      const qrCodes = await generateStudentQrCodes({
        projectName: project.schoolName,
        className: cls.className,
        firstName: student.firstName,
        lastName: student.lastName,
        studentId: student.generatedStudentId,
      })
      db.update(studentsTable)
        .set({ ...qrCodes, updatedAt: now() })
        .where(eq(studentsTable.id, student.id))
        .run()
      const refreshed = db.select().from(studentsTable).where(eq(studentsTable.id, student.id)).get()
      if (!refreshed) throw new Error('The employee QR code could not be saved.')
      return toStudent(refreshed, cls.className)
    },
  )

  ipcMain.handle(
    'students:move',
    async (
      _e,
      input: { projectId: number; studentId: number; classId: number },
    ): Promise<MoveStudentResult> => {
      const project = db.select().from(projectsTable).where(eq(projectsTable.id, input.projectId)).get()
      if (!project) throw new Error('Project not found.')
      if (project.finishedAt) throw new Error('This project is finished and its roster can no longer be changed.')

      const destination = db.select().from(classesTable).where(and(
        eq(classesTable.id, input.classId),
        eq(classesTable.projectId, input.projectId),
      )).get()
      if (!destination) throw new Error('Choose a class from this project.')

      const existing = db.select().from(studentsTable).where(and(
        eq(studentsTable.id, input.studentId),
        eq(studentsTable.projectId, input.projectId),
      )).get()
      if (!existing) throw new Error('Student not found in this project.')
      if (existing.classId === destination.id) throw new Error('That student is already in this class.')
      await moveLocalStudentsToClass(input.projectId, destination, [existing.id])
      const sync = await syncStudentCloudIdentity(input.projectId, existing.id)
      const refreshed = db.select().from(studentsTable).where(eq(studentsTable.id, existing.id)).get() ?? existing
      return {
        student: toStudent(refreshed, destination.className),
        cloudSynced: sync.synced,
        ...(sync.error ? { syncError: sync.error } : {}),
      }
    },
  )

  ipcMain.handle(
    'students:moveMany',
    async (
      _e,
      input: { projectId: number; studentIds: number[]; classId: number },
    ): Promise<MoveStudentResult[]> => {
      const project = db.select().from(projectsTable).where(eq(projectsTable.id, input.projectId)).get()
      if (!project) throw new Error('Project not found.')
      if (project.finishedAt) throw new Error('This project is finished and its roster can no longer be changed.')
      const destination = db.select().from(classesTable).where(and(
        eq(classesTable.id, input.classId),
        eq(classesTable.projectId, input.projectId),
      )).get()
      if (!destination) throw new Error('Choose a class from this project.')
      if (!Array.isArray(input.studentIds) || input.studentIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
        throw new Error('Select valid students from this project.')
      }
      const movedStudents = await moveLocalStudentsToClass(input.projectId, destination, input.studentIds)
      const results: MoveStudentResult[] = []
      for (const student of movedStudents) {
        const sync = await syncStudentCloudIdentity(input.projectId, student.id)
        const refreshed = db.select().from(studentsTable).where(eq(studentsTable.id, student.id)).get()
        if (!refreshed) throw new Error(`Could not reload ${student.firstName} ${student.lastName} after moving.`)
        results.push({
          student: toStudent(refreshed, destination.className),
          cloudSynced: sync.synced,
          ...(sync.error ? { syncError: sync.error } : {}),
        })
      }
      return results
    },
  )

  ipcMain.handle(
    'students:rename',
    async (
      _e,
      input: { projectId: number; studentId: number; firstName: string; lastName: string },
    ) => {
      const project = db.select().from(projectsTable).where(eq(projectsTable.id, input.projectId)).get()
      if (!project) throw new Error('Project not found.')
      if (project.finishedAt) throw new Error('This project is finished and its roster can no longer be changed.')
      const firstName = input.firstName.trim()
      const lastName = input.lastName.trim()
      if (!firstName || !lastName || firstName.length > 100 || lastName.length > 100) {
        throw new Error('Enter a first and last name under 100 characters.')
      }
      const student = db.select().from(studentsTable).where(and(
        eq(studentsTable.id, input.studentId),
        eq(studentsTable.projectId, input.projectId),
      )).get()
      if (!student) throw new Error('Student not found in this project.')
      const cls = db.select().from(classesTable).where(and(
        eq(classesTable.id, student.classId),
        eq(classesTable.projectId, input.projectId),
      )).get()
      if (!cls) throw new Error('The student’s class or department is missing from this project.')
      const qrCodes = await generateStudentQrCodes({
        projectName: project.schoolName,
        className: cls.className,
        firstName,
        lastName,
        studentId: student.generatedStudentId,
      })
      db.update(studentsTable)
        .set({ firstName, lastName, ...qrCodes, updatedAt: now() })
        .where(eq(studentsTable.id, student.id))
        .run()
      const sync = await syncStudentCloudIdentity(input.projectId, student.id)
      const refreshed = db.select().from(studentsTable).where(eq(studentsTable.id, student.id)).get()
      if (!refreshed) throw new Error('The renamed student could not be loaded.')
      return {
        student: toStudent(refreshed, cls.className),
        cloudSynced: sync.synced,
        ...(sync.error ? { syncError: sync.error } : {}),
      }
    },
  )

  ipcMain.handle(
    'students:list',
    async (
      _e,
      { projectId, classId }: { projectId: number; classId?: number },
    ): Promise<Student[]> => {
      const rosterFilter = classId
        ? and(eq(studentsTable.projectId, projectId), eq(studentsTable.classId, classId))
        : eq(studentsTable.projectId, projectId)
      const rows = db
        .select({
          student: studentsTable,
          className: classesTable.className,
        })
        .from(studentsTable)
        .leftJoin(classesTable, eq(studentsTable.classId, classesTable.id))
        .where(rosterFilter)
        .orderBy(classesTable.className, studentsTable.lastName, studentsTable.firstName)
        .all()

      const photoCounts = new Map(
        db
          .select({ studentId: capturesTable.studentId, photoCount: count() })
          .from(capturesTable)
          .where(and(eq(capturesTable.projectId, projectId), isNull(capturesTable.groupId)))
          .groupBy(capturesTable.studentId)
          .all()
          .flatMap(({ studentId, photoCount }) => studentId === null ? [] : [[studentId, photoCount] as const]),
      )

      return rows.map(({ student: s, className }) =>
        toStudent(s, className ?? '', photoCounts.get(s.id) ?? 0),
      )
    },
  )
}
