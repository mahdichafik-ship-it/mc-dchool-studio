import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { formatStudentFolderName } from './photoFileNaming.ts'

export interface ProjectPhotoStorageIdentity {
  id: number
  cloudId?: number | null
  schoolName: string
  photoStoragePolicyVersion?: number
}

export interface PersonPhotoStorageIdentity {
  firstName: string
  lastName: string
  generatedStudentId: string
}

export const LEGACY_PHOTO_STORAGE_POLICY_VERSION = 1
export const UNIFIED_PHOTO_STORAGE_POLICY_VERSION = 2
export const UNIFIED_PHOTO_STORAGE_ROLLOUT_AT = '2026-12-23T22:00:00.000Z'

export function shouldUseUnifiedPhotoStorage(createdAt: string | null | undefined): boolean {
  if (typeof createdAt !== 'string' || !/(Z|[+-]\d\d:\d\d)$/i.test(createdAt)) return false
  const projectCreatedAt = Date.parse(createdAt)
  const rolloutAt = Date.parse(UNIFIED_PHOTO_STORAGE_ROLLOUT_AT)
  return Number.isFinite(projectCreatedAt) && projectCreatedAt >= rolloutAt
}

function safeFolderName(value: string): string {
  if (/^\.{1,2}$/.test(value.trim())) return 'Unknown'
  return value.trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .slice(0, 120) || 'Unknown'
}

export function getProjectPhotoRoot(
  photosDir: string,
  project: ProjectPhotoStorageIdentity,
): string {
  const readableName = safeFolderName(project.schoolName)
  if (project.photoStoragePolicyVersion !== UNIFIED_PHOTO_STORAGE_POLICY_VERSION) {
    return join(photosDir, readableName)
  }
  const stableId = project.cloudId ?? project.id
  return join(photosDir, `${stableId}_${readableName}`)
}

/**
 * Root for all new managed originals. Use the immutable local SQLite project
 * ID so cloud identity repairs and project-name changes cannot redirect later
 * captures into a second folder. Existing records must keep using storedPath.
 */
export function getManagedProjectPhotoRoot(
  photosDir: string,
  project: ProjectPhotoStorageIdentity,
): string {
  return join(photosDir, `${project.id}_${safeFolderName(project.schoolName)}`)
}

export function isWithinPhotoRoot(photosDir: string, candidatePath: string): boolean {
  const pathFromRoot = relative(resolve(photosDir), resolve(candidatePath))
  return pathFromRoot !== ''
    && pathFromRoot !== '..'
    && !pathFromRoot.startsWith(`..${sep}`)
    && !isAbsolute(pathFromRoot)
}

export function assertManagedPhotoDestination(photosDir: string, destinationPath: string): void {
  if (!isWithinPhotoRoot(photosDir, destinationPath)) {
    throw new Error('New photo originals must be stored under the managed PHOTOS folder.')
  }
}

export function getManagedPersonPhotoFolder(
  photosDir: string,
  project: ProjectPhotoStorageIdentity,
  className: string,
  person: PersonPhotoStorageIdentity,
): string {
  return join(
    getManagedProjectPhotoRoot(photosDir, project),
    safeFolderName(className || 'Unassigned Class'),
    safeFolderName(formatStudentFolderName(
      person.firstName,
      person.lastName,
      person.generatedStudentId,
    )),
  )
}

export function getManagedGroupPhotoFolder(
  photosDir: string,
  project: ProjectPhotoStorageIdentity,
  className: string,
  groupName: string,
): string {
  return join(
    getManagedProjectPhotoRoot(photosDir, project),
    safeFolderName(className || 'Unassigned Class'),
    safeFolderName(groupName || 'Unassigned Group'),
  )
}

export function getManagedUnassignedPhotoFolder(
  photosDir: string,
  project: ProjectPhotoStorageIdentity,
): string {
  return join(getManagedProjectPhotoRoot(photosDir, project), 'Unassigned')
}

export function getPersonPhotoFolder(
  photosDir: string,
  project: ProjectPhotoStorageIdentity,
  className: string,
  person: PersonPhotoStorageIdentity,
): string {
  return join(
    getProjectPhotoRoot(photosDir, project),
    safeFolderName(className || 'Unassigned Class'),
    safeFolderName(formatStudentFolderName(
      person.firstName,
      person.lastName,
      person.generatedStudentId,
    )),
  )
}

export function getGroupPhotoFolder(
  photosDir: string,
  project: ProjectPhotoStorageIdentity,
  className: string,
  groupName: string,
): string {
  return join(
    getProjectPhotoRoot(photosDir, project),
    safeFolderName(className || 'Unassigned Class'),
    safeFolderName(groupName || 'Unassigned Group'),
  )
}

export function getUnassignedPhotoFolder(
  photosDir: string,
  project: ProjectPhotoStorageIdentity,
): string {
  return join(getProjectPhotoRoot(photosDir, project), 'Unassigned')
}
