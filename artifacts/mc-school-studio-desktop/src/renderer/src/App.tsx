import React, { useState, useCallback, useEffect } from 'react'
import { AppLayout } from '@/components/layout/AppLayout'
import { ProjectList } from '@/pages/ProjectList'
import { ProjectView } from '@/pages/ProjectView'
import { Settings } from '@/pages/Settings'
import { Toaster } from '@/components/ui/toast'
import { Dialog } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useClasses, usePhotoEvents } from '@/hooks/useApi'
import { addToast } from '@/components/ui/toast'
import type { PhotoMatchedEvent, PhotoMarkerEvent, PhotoUnmatchedEvent } from '@/hooks/useApi'

type Page = 'projects' | 'project-view' | 'settings'
type AuthMember = { email: string; role: 'owner' | 'admin' | 'assistant' | 'photographer' }
type AuthState = { status: 'loading' | 'signed-out' | 'signed-in'; member?: AuthMember; error?: string; offline?: boolean }

function SignInScreen({ onSignIn, error, busy }: { onSignIn: () => void; error?: string; busy: boolean }) {
  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center px-6">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-sm p-8 text-center">
        <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center overflow-hidden rounded-2xl bg-black">
          <img src="./volume-capture-logo.png" alt="Volume Capture" className="h-full w-full object-cover" />
        </div>
        <h1 className="text-2xl font-bold text-slate-900">Sign in to Volume Capture</h1>
        <p className="mt-3 text-sm leading-6 text-slate-500">
          Sign in securely in your browser. Your studio projects and permissions will be loaded automatically.
        </p>
        {error && (
          <div className="mt-5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-left text-sm text-red-700">
            {error}
          </div>
        )}
        <button
          className="mt-6 w-full rounded-lg bg-teal-600 px-4 py-3 text-sm font-semibold text-white hover:bg-teal-700 disabled:opacity-50"
          onClick={onSignIn}
          disabled={busy}
        >
          {busy ? 'Waiting for browser sign-in…' : 'Sign in with your studio account'}
        </button>
        <p className="mt-5 text-xs text-slate-400">
          A browser window will open. No Mac or connection token setup is required.
        </p>
      </div>
    </div>
  )
}

export default function App() {
  const [currentPage, setCurrentPage] = useState<Page>('projects')
  const [activeProjectId, setActiveProjectId] = useState<number | null>(null)
  const [activeProjectName, setActiveProjectName] = useState<string>('')
  const [activeProjectType, setActiveProjectType] = useState<'school' | 'corporate'>('school')
  const [selectedClassId, setSelectedClassId] = useState<number | null>(null)
  const [auth, setAuth] = useState<AuthState>({ status: 'loading' })
  const [authBusy, setAuthBusy] = useState(false)
  const [appVersion, setAppVersion] = useState('')
  const [addClassDialogOpen, setAddClassDialogOpen] = useState(false)
  const [newClassName, setNewClassName] = useState('')
  const [classCreateError, setClassCreateError] = useState('')
  const [creatingClass, setCreatingClass] = useState(false)
  const [classRenameDialogOpen, setClassRenameDialogOpen] = useState(false)
  const [editingClassId, setEditingClassId] = useState<number | null>(null)
  const [editingClassName, setEditingClassName] = useState('')
  const [classRenameError, setClassRenameError] = useState('')
  const [renamingClass, setRenamingClass] = useState(false)
  const [captureNotificationsEnabled, setCaptureNotificationsEnabled] = useState(
    () => window.localStorage.getItem('capture-notifications-enabled') !== 'false',
  )
  const {
    data: activeProjectClasses,
    reload: reloadActiveProjectClasses,
  } = useClasses(currentPage === 'project-view' ? activeProjectId : null)

  const loadAuth = useCallback(async () => {
    const result = await window.api.invoke('auth:getSession')
    setAuth((previous) => {
      if (previous.status === 'signed-in' && previous.offline && result.signedIn && !result.offline) {
        addToast({
          type: 'success',
          title: 'Cloud connection restored',
          description: 'Local captures remain safe. Use Upload & Finish Project or retry when ready.',
        })
      }
      return result.signedIn
        ? { status: 'signed-in', member: result.member, offline: result.offline }
        : { status: 'signed-out', error: result.error }
    })
  }, [])

  useEffect(() => {
    loadAuth().catch(() => setAuth({ status: 'signed-out', error: 'Could not check your desktop session.' }))
  }, [loadAuth])

  useEffect(() => {
    window.api.invoke('app:getVersion').then(setAppVersion)
  }, [])

  useEffect(() => {
    if (auth.status !== 'signed-in') return
    let checking = false
    const refreshSession = async () => {
      if (checking) return
      checking = true
      try {
        const result = await window.api.invoke('auth:getSession')
        setAuth((previous) => {
          if (previous.status === 'signed-in' && previous.offline && result.signedIn && !result.offline) {
            addToast({
              type: 'success',
              title: 'Cloud connection restored',
              description: 'Local captures remain safe. Use Upload & Finish Project or retry when ready.',
            })
          }
          return result.signedIn
            ? { status: 'signed-in', member: result.member, offline: result.offline }
            : { status: 'signed-out', error: result.error }
        })
      } finally {
        checking = false
      }
    }
    const interval = window.setInterval(() => { void refreshSession() }, 15_000)
    const markOffline = () => {
      void window.api.invoke('connection:networkHint', { online: false }).catch(() => undefined)
      setAuth((previous) => previous.status === 'signed-in'
        ? { ...previous, offline: true }
        : previous)
    }
    const markOnline = () => {
      void window.api.invoke('connection:networkHint', { online: true }).catch(() => undefined)
      void refreshSession()
    }
    window.addEventListener('online', markOnline)
    window.addEventListener('offline', markOffline)
    return () => {
      window.clearInterval(interval)
      window.removeEventListener('online', markOnline)
      window.removeEventListener('offline', markOffline)
    }
  }, [auth.status])

  useEffect(() => window.api.on('auth:retired', (session) => {
    setAuth({ status: 'signed-out', error: session.error })
  }), [])

  useEffect(() => window.api.on('auth:sessionInvalidated', (session) => {
    setAuth({ status: 'signed-out', error: session.error })
  }), [])

  const signIn = useCallback(async () => {
    setAuthBusy(true)
    setAuth({ status: 'signed-out' })
    try {
      const result = await window.api.invoke('auth:signIn')
      setAuth(result.signedIn
        ? { status: 'signed-in', member: result.member }
        : { status: 'signed-out', error: result.error })
    } catch {
      setAuth({ status: 'signed-out', error: 'Sign-in could not be completed. Please try again.' })
    } finally {
      setAuthBusy(false)
    }
  }, [])

  const handleMatched = useCallback((data: PhotoMatchedEvent) => {
    if (!captureNotificationsEnabled) return
    if (data.preview) return
    addToast({
      type: 'success',
      title: `Photo matched: ${data.student.firstName} ${data.student.lastName}`,
      description: data.photo.fileName,
    })
  }, [captureNotificationsEnabled])

  const handleUnmatched = useCallback((data: PhotoUnmatchedEvent) => {
    if (!captureNotificationsEnabled) return
    addToast({
      type: 'error',
      title: 'Photo could not be matched',
      description: data.reason,
    })
  }, [captureNotificationsEnabled])

  const handleMarker = useCallback((data: PhotoMarkerEvent) => {
    if (!captureNotificationsEnabled) return
    addToast({
      type: 'info',
      title: `Now photographing: ${data.student.firstName} ${data.student.lastName}`,
      description: 'The next portraits will be assigned to this student until the next QR marker.',
    })
  }, [captureNotificationsEnabled])

  const changeCaptureNotifications = useCallback((enabled: boolean) => {
    setCaptureNotificationsEnabled(enabled)
    window.localStorage.setItem('capture-notifications-enabled', String(enabled))
  }, [])

  usePhotoEvents(handleMatched, handleUnmatched, handleMarker)

  if (auth.status === 'loading') {
    return <div className="min-h-screen bg-slate-50 flex items-center justify-center text-sm text-slate-500">Checking your session…</div>
  }

  if (auth.status !== 'signed-in') {
    return <SignInScreen onSignIn={signIn} error={auth.error} busy={authBusy} />
  }

  const openProject = (id: number, name: string, projectType: 'school' | 'corporate') => {
    setActiveProjectId(id)
    setActiveProjectName(name)
    setActiveProjectType(projectType)
    setSelectedClassId(null)
    setCurrentPage('project-view')
  }

  const navigate = (page: Page) => {
    if (page !== 'project-view') setSelectedClassId(null)
    setCurrentPage(page)
  }

  const handleAddClass = () => {
    if (!activeProjectId) return
    setNewClassName('')
    setClassCreateError('')
    setAddClassDialogOpen(true)
  }

  const handleCreateClass = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!activeProjectId) return
    const label = activeProjectType === 'corporate' ? 'Group' : 'Class'
    const className = newClassName.trim()
    if (!className) return
    setCreatingClass(true)
    setClassCreateError('')
    try {
      const result = await window.api.invoke('classes:create', {
        projectId: activeProjectId,
        className,
      })
      await reloadActiveProjectClasses()
      setSelectedClassId(result.class.id)
      setAddClassDialogOpen(false)
      addToast({
        type: 'success',
        title: `${label} created`,
        description: result.cloudSynced
          ? `${result.class.className} is ready and synced to cloud.`
          : `${result.class.className} is ready locally; cloud sync will retry when connected.`,
      })
    } catch (error) {
      setClassCreateError(error instanceof Error ? error.message : String(error))
      addToast({
        type: 'error',
        title: `Could not create ${label.toLowerCase()}`,
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setCreatingClass(false)
    }
  }

  const handleOpenRenameClass = (classId: number) => {
    const selected = activeProjectClasses.find((item) => item.id === classId)
    if (!selected) return
    setEditingClassId(classId)
    setEditingClassName(selected.className)
    setClassRenameError('')
    setClassRenameDialogOpen(true)
  }

  const handleRenameClass = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!activeProjectId || editingClassId === null) return
    const className = editingClassName.trim()
    if (!className) return
    setRenamingClass(true)
    setClassRenameError('')
    try {
      const result = await window.api.invoke('classes:rename', {
        projectId: activeProjectId,
        classId: editingClassId,
        className,
      })
      await reloadActiveProjectClasses()
      setClassRenameDialogOpen(false)
      addToast({
        type: result.cloudSynced || !result.syncError ? 'success' : 'error',
        title: result.cloudSynced
          ? `${activeProjectType === 'corporate' ? 'Group' : 'Class'} updated`
          : result.syncError
            ? 'Class saved locally; cloud sync needs attention'
            : `${activeProjectType === 'corporate' ? 'Group' : 'Class'} saved locally`,
        description: result.cloudSynced
          ? `${className} and its roster are synced. Existing photos remain attached.`
          : result.syncError
            ? `${className} is safe locally, but cloud sync failed: ${result.syncError}`
            : `${className} is saved locally and will sync when the connection returns.`,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setClassRenameError(message)
      addToast({ type: 'error', title: 'Could not rename class', description: message })
    } finally {
      setRenamingClass(false)
    }
  }

  return (
    <AppLayout
      currentPage={currentPage}
      onNavigate={navigate}
      projectName={activeProjectName}
      projectType={activeProjectType}
      projectClasses={activeProjectClasses}
      selectedClassId={selectedClassId}
      onSelectClass={setSelectedClassId}
      onAddClass={() => void handleAddClass()}
      onRenameClass={handleOpenRenameClass}
      offline={auth.offline}
      version={appVersion}
    >
      {currentPage === 'projects' && (
        <ProjectList onOpenProject={openProject} offline={auth.offline === true} />
      )}
      {currentPage === 'project-view' && activeProjectId && (
        <ProjectView
          projectId={activeProjectId}
          onBack={() => setCurrentPage('projects')}
          classes={activeProjectClasses}
          selectedClassId={selectedClassId}
          onSelectedClassIdChange={setSelectedClassId}
          reloadClasses={reloadActiveProjectClasses}
          offline={auth.offline === true}
        />
      )}
      {currentPage === 'settings' && (
        <Settings
          member={auth.member}
          offline={auth.offline === true}
          captureNotificationsEnabled={captureNotificationsEnabled}
          onCaptureNotificationsChange={changeCaptureNotifications}
          onSignedOut={() => setAuth({ status: 'signed-out', error: 'You have signed out of this desktop.' })}
        />
      )}
      <Dialog
        open={addClassDialogOpen}
        onClose={() => setAddClassDialogOpen(false)}
        title={`Add ${activeProjectType === 'corporate' ? 'group' : 'class'}`}
      >
        <form onSubmit={(event) => void handleCreateClass(event)}>
          <label className="block text-sm font-medium text-slate-700">
            {activeProjectType === 'corporate' ? 'Group' : 'Class'} name
            <Input
              autoFocus
              required
              maxLength={120}
              value={newClassName}
              onChange={(event) => setNewClassName(event.target.value)}
              placeholder={activeProjectType === 'corporate' ? 'e.g. Marketing' : 'e.g. Class 4B'}
              className="mt-1.5"
            />
          </label>
          {classCreateError && <p role="alert" className="mt-2 text-sm text-red-700">{classCreateError}</p>}
          <div className="mt-5 flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setAddClassDialogOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={creatingClass || !newClassName.trim()}>
              {creatingClass ? 'Creating…' : 'Create'}
            </Button>
          </div>
        </form>
      </Dialog>
      <Dialog
        open={classRenameDialogOpen}
        onClose={() => { if (!renamingClass) setClassRenameDialogOpen(false) }}
        title={`Rename ${activeProjectType === 'corporate' ? 'group' : 'class'}`}
      >
        <form onSubmit={(event) => void handleRenameClass(event)}>
          <label className="block text-sm font-medium text-slate-700">
            New {activeProjectType === 'corporate' ? 'group' : 'class'} name
            <Input
              autoFocus
              required
              maxLength={120}
              data-testid="input-class-name"
              value={editingClassName}
              onChange={(event) => setEditingClassName(event.target.value)}
              className="mt-1.5"
            />
          </label>
          <p className="mt-3 rounded-lg bg-slate-50 p-3 text-xs leading-5 text-slate-600">
            This updates the roster, class-photo group, and student QR details together. Existing photographs and ratings are kept.
          </p>
          {classRenameError && <p role="alert" className="mt-2 text-sm text-red-700">{classRenameError}</p>}
          <div className="mt-5 flex justify-end gap-2">
            <Button type="button" variant="outline" data-testid="button-cancel-class-rename" onClick={() => setClassRenameDialogOpen(false)} disabled={renamingClass}>
              Cancel
            </Button>
            <Button type="submit" data-testid="button-save-class-name" disabled={renamingClass || !editingClassName.trim()}>
              {renamingClass ? 'Saving…' : 'Save class name'}
            </Button>
          </div>
        </form>
      </Dialog>
      <Toaster />
    </AppLayout>
  )
}
