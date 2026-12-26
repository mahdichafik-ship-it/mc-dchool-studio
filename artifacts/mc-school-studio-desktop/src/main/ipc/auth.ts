import { ipcMain, shell } from 'electron'
import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { getDb, getPhotosDir } from '../db'
import {
  capturesTable,
  classesTable,
  groupCaptureFilesTable,
  groupCapturesTable,
  groupMembersTable,
  groupsTable,
  imageFilesTable,
  photosTable,
  projectsTable,
  qrMarkersTable,
  studentsTable,
} from '../db/schema'
import { inArray } from 'drizzle-orm'
import { retireLocalProjects } from '../lib/retirement'
import { enableWatchersAfterSignIn, stopAllWatchersForRetirement } from './watcher'
import { disableCloudImportsForRetirement, enableCloudImportsAfterSignIn } from './cloud'
import {
  deleteSetting,
  getDesktopApiUrl,
  getSetting,
  readConnectionToken,
  saveConnectionToken,
  setSetting,
  disableCloudSyncForRetirement,
  enableCloudSyncAfterSignIn,
  waitForActiveUploads,
  invalidateDesktopCredentials,
  markCloudSessionUnavailable,
  markCloudSessionVerified,
} from './upload'
import { getOfflineDesktopSession, parseCachedDesktopMember } from '../lib/offlineSession'

type AuthMember = { email: string; role: 'owner' | 'admin' | 'assistant' | 'photographer' }
type AuthSession = { signedIn: boolean; member?: AuthMember; error?: string; offline?: boolean }
type CurrentSessionPayload = {
  member?: AuthMember
  error?: string
  retirement?: { retiredAt: string | null; acknowledgedAt: string | null } | null
}

async function clearLocalProjectData() {
  disableCloudSyncForRetirement()
  const cloudImportsDrained = disableCloudImportsForRetirement()
  await stopAllWatchersForRetirement()
  await waitForActiveUploads()
  await cloudImportsDrained
  const db = getDb()
  return retireLocalProjects(
    {
      listProjects: () => db
        .select({ id: projectsTable.id, schoolName: projectsTable.schoolName })
        .from(projectsTable)
        .all(),
      listPhotoPaths: () => db
        .select({ filePath: photosTable.filePath })
        .from(photosTable)
        .all()
        .map((photo) => photo.filePath),
      clearProjects: () => {
        const projectIds = db
          .select({ id: projectsTable.id })
          .from(projectsTable)
          .all()
          .map((project) => project.id)
        if (projectIds.length === 0) return

        db.transaction((tx) => {
          const captureIds = tx
            .select({ id: capturesTable.id })
            .from(capturesTable)
            .where(inArray(capturesTable.projectId, projectIds))
            .all()
            .map((capture) => capture.id)
          const groupCaptureIds = tx
            .select({ id: groupCapturesTable.id })
            .from(groupCapturesTable)
            .where(inArray(groupCapturesTable.projectId, projectIds))
            .all()
            .map((capture) => capture.id)
          const groupIds = tx
            .select({ id: groupsTable.id })
            .from(groupsTable)
            .where(inArray(groupsTable.projectId, projectIds))
            .all()
            .map((group) => group.id)

          if (captureIds.length > 0) {
            tx.delete(imageFilesTable)
              .where(inArray(imageFilesTable.captureId, captureIds))
              .run()
          }
          if (groupCaptureIds.length > 0) {
            tx.delete(groupCaptureFilesTable)
              .where(inArray(groupCaptureFilesTable.captureId, groupCaptureIds))
              .run()
          }
          if (groupIds.length > 0) {
            tx.delete(groupMembersTable)
              .where(inArray(groupMembersTable.groupId, groupIds))
              .run()
          }
          tx.delete(qrMarkersTable)
            .where(inArray(qrMarkersTable.projectId, projectIds))
            .run()
          if (groupCaptureIds.length > 0) {
            tx.delete(groupCapturesTable)
              .where(inArray(groupCapturesTable.id, groupCaptureIds))
              .run()
          }
          if (captureIds.length > 0) {
            tx.delete(capturesTable)
              .where(inArray(capturesTable.id, captureIds))
              .run()
          }
          if (groupIds.length > 0) {
            tx.delete(groupsTable)
              .where(inArray(groupsTable.id, groupIds))
              .run()
          }
          tx.delete(photosTable)
            .where(inArray(photosTable.projectId, projectIds))
            .run()
          tx.delete(studentsTable)
            .where(inArray(studentsTable.projectId, projectIds))
            .run()
          tx.delete(classesTable)
            .where(inArray(classesTable.projectId, projectIds))
            .run()
          tx.delete(projectsTable)
            .where(inArray(projectsTable.id, projectIds))
            .run()
        })
      },
    },
    {
      remove: (path) => rmSync(path, { recursive: true, force: true }),
    },
    getPhotosDir(),
  )
}

async function postJson(url: string, body: Record<string, unknown>, timeoutMs: number) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>
  return { response, payload }
}

async function performCurrentSessionCheck(): Promise<AuthSession> {
  const apiUrl = getDesktopApiUrl().replace(/\/+$/, '')
  const connectionToken = readConnectionToken()
  if (!connectionToken) return { signedIn: false }
  if (getSetting('desktop_retired') === '1') {
    try {
      await clearLocalProjectData()
    } catch (error) {
      return {
        signedIn: false,
        error: `This desktop was retired, but its local project data could not be cleared. Close the app and try again. (${String(error)})`,
      }
    }
    if (connectionToken) {
      const acknowledgement = await fetch(`${apiUrl}/api/desktop/retirement/acknowledge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${connectionToken}` },
        signal: AbortSignal.timeout(5000),
      }).catch(() => null)
      if (acknowledgement?.ok) {
        deleteSetting('desktop_connection_token')
        deleteSetting('desktop_cached_member')
      }
    }
    return {
      signedIn: false,
      error: 'This desktop was retired by the studio owner. Local project and photo data was cleared and cloud sync is disabled.',
    }
  }

  const getOfflineSession = (): AuthSession => {
    const cachedSession = getOfflineDesktopSession({
      hasConnectionToken: true,
      isRetired: false,
      cachedMember: parseCachedDesktopMember(getSetting('desktop_cached_member')),
    })
    return cachedSession ?? {
      signedIn: false,
      error: 'Could not reach Volume Capture. Connect to the internet once to finish setting up this desktop.',
    }
  }

  try {
    const response = await fetch(`${apiUrl}/api/desktop/me`, {
      headers: { Authorization: `Bearer ${connectionToken}` },
      signal: AbortSignal.timeout(5000),
    })
    const payload = await response.json().catch(() => ({})) as CurrentSessionPayload
    if (response.ok && payload.retirement) {
      setSetting('desktop_retired', '1')
      try {
        await clearLocalProjectData()
      } catch (error) {
        return {
          signedIn: false,
          error: `This desktop was retired, but its local project data could not be cleared. Close the app and try again. (${String(error)})`,
        }
      }

      const acknowledgement = await fetch(`${apiUrl}/api/desktop/retirement/acknowledge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${connectionToken}` },
        signal: AbortSignal.timeout(5000),
      }).catch(() => null)
      if (acknowledgement?.ok) {
        deleteSetting('desktop_connection_token')
      }
      return {
        signedIn: false,
        error: acknowledgement?.ok
          ? 'This desktop was retired by the studio owner. Local project and photo data was cleared and cloud sync is disabled.'
          : 'This desktop was retired by the studio owner. Local project and photo data was cleared and cloud sync is disabled. Retirement acknowledgement will retry when the app reconnects.',
      }
    }
    if (response.ok && payload.member) {
      setSetting('desktop_cached_member', JSON.stringify(payload.member))
      markCloudSessionVerified('connection check', apiUrl)
      return { signedIn: true, member: payload.member }
    }
    if (response.status === 401) {
      invalidateDesktopCredentials(false, { source: 'connection check', apiUrl, httpStatus: response.status })
      return { signedIn: false, error: 'Your desktop session was signed out or revoked. Sign in again.' }
    }
    if (response.status >= 500) {
      markCloudSessionUnavailable({ source: 'connection check', apiUrl, httpStatus: response.status })
      return getOfflineSession()
    }
    markCloudSessionUnavailable({ source: 'connection check', apiUrl, httpStatus: response.status })
    return { signedIn: false, error: payload.error ?? `Could not reach Volume Capture (${response.status})` }
  } catch (error) {
    markCloudSessionUnavailable({ source: 'connection check', apiUrl, error })
    return getOfflineSession()
  }
}

let currentSessionCheck: Promise<AuthSession> | null = null

export function fetchCurrentSession(): Promise<AuthSession> {
  if (currentSessionCheck) return currentSessionCheck
  currentSessionCheck = performCurrentSessionCheck().finally(() => {
    currentSessionCheck = null
  })
  return currentSessionCheck
}

export function registerAuthHandlers() {
  ipcMain.handle('auth:getSession', fetchCurrentSession)

  ipcMain.handle('auth:refresh', async (): Promise<AuthSession> => {
    const { apiUrl, connectionToken } = getUploadConfig()
    if (!connectionToken) return { signedIn: false, error: 'Sign in to Volume Capture first.' }
    try {
      const response = await fetch(`${apiUrl}/api/desktop/auth/refresh`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${connectionToken}` },
        signal: AbortSignal.timeout(5000),
      })
      const payload = await response.json().catch(() => ({})) as { token?: string; member?: AuthMember; error?: string }
      if (!response.ok || !payload.token || !payload.member) {
        if (response.status === 401) invalidateDesktopCredentials()
        return { signedIn: false, error: payload.error ?? 'Your desktop session could not be refreshed.' }
      }
      saveConnectionToken(payload.token)
      setSetting('desktop_cached_member', JSON.stringify(payload.member))
      enableCloudSyncAfterSignIn()
      return { signedIn: true, member: payload.member }
    } catch {
      return { signedIn: false, error: 'Could not refresh the desktop session.' }
    }
  })

  ipcMain.handle('auth:signOut', () => {
    invalidateDesktopCredentials()
    return { ok: true }
  })

  ipcMain.handle('auth:signIn', async (): Promise<AuthSession> => {
    const apiUrl = getDesktopApiUrl().replace(/\/+$/, '')
    const clientSecret = randomBytes(32).toString('base64url')

    try {
      const started = await postJson(`${apiUrl}/api/desktop/auth/start`, { clientSecret }, 10000)
      if (!started.response.ok || typeof started.payload.code !== 'string') {
        return {
          signedIn: false,
          error: typeof started.payload.error === 'string'
            ? started.payload.error
            : 'Could not start browser sign-in. Make sure the desktop release is up to date.',
        }
      }

      const code = started.payload.code
      const connectUrl = `${apiUrl}/desktop/connect?code=${encodeURIComponent(code)}`
      if (!(process.env.CI === 'true' && process.env.MC_SCHOOL_STUDIO_SMOKE_SKIP_BROWSER === '1')) {
        await shell.openExternal(connectUrl)
      }

      const deadline = Date.now() + 10 * 60 * 1000
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2000))
        const status = await postJson(`${apiUrl}/api/desktop/auth/status`, { code, clientSecret }, 10000)
        if (!status.response.ok) {
          return { signedIn: false, error: 'The desktop sign-in request could not be verified. Start again.' }
        }
        if (status.payload.status === 'expired') {
          return { signedIn: false, error: 'The browser sign-in request expired. Click Sign in to try again.' }
        }
        if (status.payload.status !== 'approved') continue

        const exchanged = await postJson(`${apiUrl}/api/desktop/auth/exchange`, { code, clientSecret }, 10000)
        if (!exchanged.response.ok || typeof exchanged.payload.token !== 'string') {
          return {
            signedIn: false,
            error: typeof exchanged.payload.error === 'string'
              ? exchanged.payload.error
              : 'The browser sign-in could not be completed. Start again.',
          }
        }
        const member = exchanged.payload.member as AuthMember
        setSetting('upload_api_url', apiUrl)
        setSetting('desktop_cached_member', JSON.stringify(member))
        saveConnectionToken(exchanged.payload.token)
        enableCloudSyncAfterSignIn()
        enableCloudImportsAfterSignIn()
        enableWatchersAfterSignIn()
        return { signedIn: true, member }
      }
      return { signedIn: false, error: 'Sign-in timed out. Click Sign in to try again.' }
    } catch {
      return {
        signedIn: false,
        error: 'Could not connect to Volume Capture. Check your internet connection and try again.',
      }
    }
  })
}