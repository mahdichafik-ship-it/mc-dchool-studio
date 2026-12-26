/**
 * Cloud sync IPC handlers.
 * Lets the desktop app list and pull projects directly from the cloud API
 * using the configured apiUrl + connection token — no JSON file needed.
 */

import { ipcMain } from 'electron'
import { eq } from 'drizzle-orm'
import { getDb } from '../db'
import { projectsTable, classesTable, studentsTable, groupsTable, groupMembersTable, settingsTable } from '../db/schema'
import { prepareProjectFolders, reconcileDefaultGroups } from './projects'
import {
  getUploadConfig,
  getSetting,
  invalidateDesktopCredentials,
  isCloudSessionVerified,
  markCloudSessionUnavailable,
  markCloudSessionVerified,
  recordCloudServiceFailure,
} from './upload'
import { WorkBarrier } from '../lib/workBarrier'
import { serializeDefaultGroupRosterSnapshot } from '../lib/groupRoster'
import { normalizeProjectType } from '../../shared/types'
import { shouldUseUnifiedPhotoStorage } from '../lib/projectPhotoStorage'

function now() {
  return new Date().toISOString()
}

export interface CloudProject {
  id: number
  projectType: 'school' | 'corporate'
  schoolName: string
  createdAt?: string
  photoDate: string | null
  address: string | null
  contactName: string | null
  classCount: number
  studentCount: number
  updatedAt: string
}

const cloudImportBarrier = new WorkBarrier()

export function disableCloudImportsForRetirement(): Promise<void> {
  return cloudImportBarrier.disableAndDrain()
}

export function enableCloudImportsAfterSignIn(): void {
  cloudImportBarrier.enable()
}

export function registerCloudHandlers() {
  // List all projects available on the cloud API
  ipcMain.handle('cloud:listProjects', async (): Promise<{ ok: boolean; projects?: CloudProject[]; error?: string }> => {
    const { apiUrl, connectionToken } = getUploadConfig()
    if (!apiUrl || !connectionToken) {
       return { ok: false, error: 'Sign in to Volume Capture before syncing projects.' }
    }
    if (!isCloudSessionVerified()) {
      return { ok: false, error: 'Cloud sync needs an internet connection. Local projects remain available offline.' }
    }

    try {
      const url = `${apiUrl.replace(/\/+$/, '')}/api/desktop/projects`
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${connectionToken}` },
        signal: AbortSignal.timeout(10000),
      })

      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string }
        const error = body.error ? new Error(body.error) : undefined
        if (res.status === 401) {
          invalidateDesktopCredentials(true, { source: 'cloud sync', apiUrl, httpStatus: res.status, error })
        } else if (res.status >= 500) {
          markCloudSessionUnavailable({ source: 'cloud sync', apiUrl, httpStatus: res.status, error })
        } else {
          recordCloudServiceFailure({ source: 'cloud sync', apiUrl, httpStatus: res.status, error })
        }
        return { ok: false, error: body.error ?? `Server returned ${res.status}` }
      }

       const projects = (await res.json() as Array<CloudProject & { projectType?: unknown }>).map((project) => ({
         ...project,
         projectType: normalizeProjectType(project.projectType),
       }))
      markCloudSessionVerified('cloud sync', apiUrl)
      return { ok: true, projects }
    } catch (err) {
      markCloudSessionUnavailable({ source: 'cloud sync', apiUrl, error: err })
      return { ok: false, error: String(err) }
    }
  })

  // Pull a specific project bundle from the cloud and import it into local SQLite
  ipcMain.handle(
    'cloud:pullProject',
    async (_e, { cloudProjectId }: { cloudProjectId: number }): Promise<{
      ok: boolean
      classesImported?: number
      studentsImported?: number
      error?: string
    }> => {
      if (cloudImportBarrier.isDisabled() || getSetting('desktop_retired') === '1') {
        return { ok: false, error: 'Cloud sync is disabled because this desktop was retired.' }
      }
      const { apiUrl, connectionToken } = getUploadConfig()
      if (!apiUrl || !connectionToken) {
         return { ok: false, error: 'Sign in to Volume Capture before pulling projects.' }
      }
      if (!isCloudSessionVerified()) {
        return { ok: false, error: 'Cloud sync needs an internet connection. Local projects remain available offline.' }
      }

      const task = cloudImportBarrier.run(async () => {
        try {
        const url = `${apiUrl.replace(/\/+$/, '')}/api/desktop/projects/${cloudProjectId}/bundle`
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${connectionToken}` },
          signal: AbortSignal.timeout(30000),
        })

        if (!res.ok) {
          const body = await res.json().catch(() => ({})) as { error?: string }
          const error = body.error ? new Error(body.error) : undefined
          if (res.status === 401) {
            invalidateDesktopCredentials(true, { source: 'cloud sync', apiUrl, httpStatus: res.status, error })
          } else if (res.status >= 500) {
            markCloudSessionUnavailable({ source: 'cloud sync', apiUrl, httpStatus: res.status, error })
          } else {
            recordCloudServiceFailure({ source: 'cloud sync', apiUrl, httpStatus: res.status, error })
          }
          return { ok: false, error: body.error ?? `Server returned ${res.status}` }
        }

        const bundle = await res.json() as {
          project: {
            id: number; projectType?: unknown; schoolName: string; createdAt?: string
            photoDate?: string; address?: string
            contactName?: string; contactEmail?: string; contactPhone?: string; notes?: string
          }
          classes: { id: number; className: string }[]
          students: {
            id: number; classId: number; className: string | null
            firstName: string; lastName: string; generatedStudentId: string
             schoolId?: string | null
            email?: string | null; phone?: string | null
            secondaryEmail?: string | null; jobTitle?: string | null
             guardianFirstName?: string | null; guardianLastName?: string | null
             company?: string | null; addressLine1?: string | null; addressLine2?: string | null
             city?: string | null; stateProvince?: string | null; zipPostalCode?: string | null
             country?: string | null; contactNote?: string | null
            officeLocation?: string | null; photoSession?: string | null
            captureNotes?: string | null
            simpleQr?: string | null; jsonQr?: string | null
          }[]
          groups?: { id: number; projectId?: number; classId?: number | null; name: string; isDefaultClassGroup?: boolean; memberStudentIds?: number[] }[]
          groupMembers?: { groupId: number; studentId: number }[]
        }
        markCloudSessionVerified('cloud sync', apiUrl)

        if (cloudImportBarrier.isDisabled() || getSetting('desktop_retired') === '1') {
          return { ok: false, error: 'Cloud sync stopped because this desktop was retired.' }
        }

        const db = getDb()
        const { project: p, classes, students } = bundle

        const imported = db.transaction((tx) => {
          const localProjects = tx.select().from(projectsTable).all()
          const projectType = normalizeProjectType(p.projectType)
          const existingProject = localProjects.find((project) => project.cloudId === p.id)
            ?? localProjects.find((project) =>
              project.cloudId === null
              && project.schoolName === p.schoolName
              && normalizeProjectType(project.projectType) === projectType)

          const projectValues = {
            cloudId: p.id,
            projectType,
            schoolName: p.schoolName,
            photoStoragePolicyVersion: existingProject?.photoStoragePolicyVersion
              ?? (shouldUseUnifiedPhotoStorage(p.createdAt) ? 2 : 1),
            photoDate: p.photoDate ?? null,
            address: p.address ?? null,
            contactName: p.contactName ?? null,
            contactEmail: p.contactEmail ?? null,
            contactPhone: p.contactPhone ?? null,
            notes: p.notes ?? null,
            createdAt: p.createdAt ?? existingProject?.createdAt ?? now(),
            updatedAt: now(),
          }
          const localProject = existingProject
            ? tx.update(projectsTable)
              .set(projectValues)
              .where(eq(projectsTable.id, existingProject.id))
              .returning()
              .get()
            : tx.insert(projectsTable)
              .values(projectValues)
              .returning()
              .get()

          // Reconcile in place so photos keep their local student foreign keys.
          // Missing cloud rows are deliberately retained; removing roster rows
          // here could orphan captures that still need to upload.
          const localClasses = tx
            .select()
            .from(classesTable)
            .where(eq(classesTable.projectId, localProject.id))
            .all()
          const classIdMap = new Map<number, number>()
          for (const cls of classes) {
            const existingClass = localClasses.find((row) => row.cloudId === cls.id)
              ?? localClasses.find((row) => row.cloudId === null && row.className === cls.className)
            const localClass = existingClass
              ? tx.update(classesTable)
                .set({
                  cloudId: cls.id,
                  className: existingClass.nameSyncPending ? existingClass.className : cls.className,
                  updatedAt: now(),
                })
                .where(eq(classesTable.id, existingClass.id))
                .returning()
                .get()
              : tx.insert(classesTable)
                .values({ cloudId: cls.id, projectId: localProject.id, className: cls.className })
                .returning()
                .get()
            classIdMap.set(cls.id, localClass.id)
          }

          const localStudents = tx
            .select()
            .from(studentsTable)
            .where(eq(studentsTable.projectId, localProject.id))
            .all()
          let studentsImported = 0
          for (const student of students) {
            const localClassId = classIdMap.get(student.classId)
            if (!localClassId) continue
            const existingStudent = localStudents.find((row) => row.cloudId === student.id)
              ?? localStudents.find((row) =>
                row.cloudId === null && row.generatedStudentId === student.generatedStudentId)
            const existingStudentClass = existingStudent
              ? localClasses.find((row) => row.id === existingStudent.classId)
              : undefined
            const preserveLocalClassIdentity = Boolean(
              existingStudent?.classSyncPending || existingStudentClass?.nameSyncPending,
            )
            const studentValues = {
              cloudId: student.id,
              projectId: localProject.id,
              classId: existingStudent?.classSyncPending ? existingStudent.classId : localClassId,
              firstName: student.firstName,
              lastName: student.lastName,
              generatedStudentId: student.generatedStudentId,
              schoolId: student.schoolId ?? null,
              email: student.email ?? null,
              phone: student.phone ?? null,
              secondaryEmail: student.secondaryEmail ?? null,
              guardianFirstName: student.guardianFirstName ?? null,
              guardianLastName: student.guardianLastName ?? null,
              company: student.company ?? null,
              addressLine1: student.addressLine1 ?? null,
              addressLine2: student.addressLine2 ?? null,
              city: student.city ?? null,
              stateProvince: student.stateProvince ?? null,
              zipPostalCode: student.zipPostalCode ?? null,
              country: student.country ?? null,
              contactNote: student.contactNote ?? null,
              jobTitle: student.jobTitle ?? null,
              officeLocation: student.officeLocation ?? null,
              photoSession: student.photoSession ?? null,
              captureNotes: student.captureNotes ?? null,
              simpleQr: preserveLocalClassIdentity ? existingStudent?.simpleQr : student.simpleQr ?? null,
              jsonQr: preserveLocalClassIdentity ? existingStudent?.jsonQr : student.jsonQr ?? null,
              updatedAt: now(),
            }
            if (existingStudent) {
              tx.update(studentsTable)
                .set(studentValues)
                .where(eq(studentsTable.id, existingStudent.id))
                .run()
            } else {
              tx.insert(studentsTable).values(studentValues).run()
            }
            studentsImported++
          }

          const localGroups = tx.select().from(groupsTable).where(eq(groupsTable.projectId, localProject.id)).all()
          const localStudentRows = tx.select().from(studentsTable).where(eq(studentsTable.projectId, localProject.id)).all()
          for (const cloudGroup of bundle.groups ?? []) {
            const localClassId = cloudGroup.classId == null
              ? null
              : classIdMap.get(cloudGroup.classId) ?? null
            const existingGroup = localGroups.find((row) => row.cloudId === cloudGroup.id)
              ?? localGroups.find((row) => row.name === cloudGroup.name && row.classId === localClassId)
            const hasPendingClassMoves = localStudentRows.some((student) => student.classSyncPending)
            const keepLocalEdits = Boolean(existingGroup?.membershipDirty)
              || (Boolean(cloudGroup.isDefaultClassGroup) && hasPendingClassMoves)
            const localGroup = keepLocalEdits ? existingGroup! : existingGroup
              ? tx.update(groupsTable).set({
                cloudId: cloudGroup.id,
                name: cloudGroup.name,
                classId: localClassId,
                isDefaultClassGroup: Boolean(cloudGroup.isDefaultClassGroup),
                updatedAt: now(),
              }).where(eq(groupsTable.id, existingGroup.id)).returning().get()
              : tx.insert(groupsTable).values({
                cloudId: cloudGroup.id,
                projectId: localProject.id,
                classId: localClassId,
                name: cloudGroup.name,
                isDefaultClassGroup: Boolean(cloudGroup.isDefaultClassGroup),
              }).returning().get()
            // A local group with pending edits is authoritative until the
            // photographer explicitly uploads it; cloud pulls must not
            // overwrite its name or membership.
            // In particular, preserve a dirty default group's prior roster
            // snapshot. reconcileDefaultGroups runs after this transaction
            // and uses that old snapshot to recognize cloud-late students
            // without restoring prior manual removals.
            if (keepLocalEdits) continue
            const memberIds = [
              ...(cloudGroup.memberStudentIds ?? []).map((studentId) => ({ groupId: cloudGroup.id, studentId })),
              ...(bundle.groupMembers ?? []),
            ]
              .filter((member) => member.groupId === cloudGroup.id)
              .map((member) => localStudentRows.find((student) => student.cloudId === member.studentId)?.id)
              .filter((id): id is number => id !== undefined)
            if (cloudGroup.memberStudentIds || bundle.groupMembers) {
              tx.delete(groupMembersTable).where(eq(groupMembersTable.groupId, localGroup.id)).run()
            }
            if (memberIds.length > 0) {
              for (const studentId of memberIds) {
                tx.insert(groupMembersTable).values({ groupId: localGroup.id, studentId }).onConflictDoNothing().run()
              }
            }
            if (localGroup.isDefaultClassGroup && localGroup.classId !== null) {
              const fullClassRoster = localStudentRows
                .filter((student) => student.classId === localGroup.classId)
                .map((student) => student.id)
              tx.insert(settingsTable)
                .values({
                  key: `default_group_initialized:${localGroup.id}`,
                  value: serializeDefaultGroupRosterSnapshot(fullClassRoster),
                })
                .onConflictDoUpdate({
                  target: settingsTable.key,
                  set: { value: serializeDefaultGroupRosterSnapshot(fullClassRoster) },
                })
                .run()
            }
          }
          return { projectId: localProject.id, classesImported: classes.length, studentsImported }
        })

         reconcileDefaultGroups(imported.projectId)
         prepareProjectFolders(db, imported.projectId)
        return { ok: true, ...imported }
      } catch (err) {
        return { ok: false, error: String(err) }
      }
      })
      return task ?? { ok: false, error: 'Cloud sync is disabled because this desktop was retired.' }
    },
  )
}
