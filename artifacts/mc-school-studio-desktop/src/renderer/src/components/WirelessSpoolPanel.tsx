import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Camera, Copy, Radio, ShieldCheck, Square, Wifi } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import type { Student } from '@/hooks/useApi'

interface LanAddress {
  name: string
  address: string
}

interface CameraCredential {
  id: string
  label: string
  username: string
  password: string
}

interface CameraStatus {
  id: string
  label: string
  username: string
  connected: boolean
  lastSeenAt: string | null
  lastFileName: string | null
  lastFileAt: string | null
  receivedCount: number
  errorCount: number
}

interface WirelessSpoolStatus {
  running: boolean
  projectId: number | null
  address: string | null
  port: number
  passivePortRange: string
  startedAt: string | null
  cameras: CameraStatus[]
  credentials: CameraCredential[]
  error: string | null
}

interface Props {
  projectId: number
  hasWatchFolder: boolean
  finished: boolean
  watcherRunning: boolean
  startWatcher: () => Promise<void>
  students: Student[]
}

const blankStatus: WirelessSpoolStatus = {
  running: false,
  projectId: null,
  address: null,
  port: 2121,
  passivePortRange: '50000-50100',
  startedAt: null,
  cameras: [],
  credentials: [],
  error: null,
}

export function WirelessSpoolPanel({
  projectId,
  hasWatchFolder,
  finished,
  watcherRunning,
  startWatcher,
  students,
}: Props) {
  const [open, setOpen] = useState(false)
  const [addresses, setAddresses] = useState<LanAddress[]>([])
  const [address, setAddress] = useState('')
  const [cameraCount, setCameraCount] = useState(1)
  const [labels, setLabels] = useState(['Nikon Z'])
  const [status, setStatus] = useState<WirelessSpoolStatus>(blankStatus)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')
  const [clockNow, setClockNow] = useState(Date.now())
  const [graceMs, setGraceMs] = useState(30_000)
  const [cameraSelections, setCameraSelections] = useState<Record<string, {
    studentId: number | null
    mode: 'selection' | 'qr'
    selectedAtMs: number | null
  }>>({})
  const statusRef = useRef(status)
  const wasRunningRef = useRef(watcherRunning)
  const active = status.running && status.projectId === projectId
  statusRef.current = status

  const reloadCameraSelections = useCallback(async (cameraIds?: string[]) => {
    const ids = cameraIds ?? statusRef.current.credentials.map((camera) => camera.id)
    if (ids.length === 0) return
    const next = await window.api.invoke('watcher:getWirelessSelections', {
      projectId,
      cameraIds: ids,
    })
    setCameraSelections(next)
  }, [projectId])

  useEffect(() => {
    let mounted = true
    void Promise.all([
      window.api.invoke('wirelessSpool:listAddresses'),
      window.api.invoke('wirelessSpool:getStatus'),
      window.api.invoke('watcher:getWirelessAssignmentGrace', { projectId }),
    ]).then(([addressResult, statusResult, graceResult]) => {
      if (!mounted) return
      const available = addressResult as LanAddress[]
      const current = statusResult as WirelessSpoolStatus
      setAddresses(available)
      setGraceMs(graceResult as number)
      setAddress(current.running && current.projectId === projectId
        ? current.address ?? ''
        : available[0]?.address ?? '')
      if (current.running && current.projectId === projectId) {
        setStatus(current)
        void reloadCameraSelections(current.credentials.map((camera) => camera.id))
      }
    }).catch((cause) => {
      if (mounted) setError(cause instanceof Error ? cause.message : String(cause))
    })
    const unsubscribe = window.api.on('wirelessSpool:status', (next: WirelessSpoolStatus) => {
      if (next.projectId === projectId || !next.running) {
        setStatus(next)
        if (next.projectId === projectId && next.running) {
          void reloadCameraSelections(next.credentials.map((camera) => camera.id))
        }
      }
    })
    const unsubscribeSelections = window.api.on('wirelessSelection:changed', (event) => {
      if (event.projectId === projectId) void reloadCameraSelections()
    })
    return () => {
      mounted = false
      unsubscribe()
      unsubscribeSelections()
      if (statusRef.current.running && statusRef.current.projectId === projectId) {
        void window.api.invoke('wirelessSpool:stop').catch(() => undefined)
      }
    }
  }, [projectId, reloadCameraSelections])

  useEffect(() => {
    if (wasRunningRef.current && !watcherRunning && statusRef.current.running
      && statusRef.current.projectId === projectId) {
      void window.api.invoke('wirelessSpool:stop').catch((cause) => {
        setError(cause instanceof Error ? cause.message : String(cause))
      })
    }
    wasRunningRef.current = watcherRunning
  }, [projectId, watcherRunning])

  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => setClockNow(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [active])

  const updateCameraCount = (count: number) => {
    setCameraCount(count)
    setLabels((current) => Array.from({ length: count }, (_, index) =>
      current[index] ?? `Nikon Z ${index + 1}`))
  }

  const start = async () => {
    setStarting(true)
    setError('')
    try {
      if (!watcherRunning) await startWatcher()
      const next = await window.api.invoke('wirelessSpool:start', {
        projectId,
        address,
        cameras: labels.slice(0, cameraCount).map((label) => ({ label })),
      }) as WirelessSpoolStatus
      setStatus(next)
      await reloadCameraSelections(next.credentials.map((camera) => camera.id))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setStarting(false)
    }
  }

  const stop = async () => {
    setError('')
    try {
      setStatus(await window.api.invoke('wirelessSpool:stop') as WirelessSpoolStatus)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const setCameraStudent = async (cameraId: string, rawStudentId: string) => {
    const studentId = rawStudentId ? Number(rawStudentId) : null
    try {
      const result = await window.api.invoke('watcher:setWirelessStudent', {
        projectId,
        cameraId,
        studentId,
      })
      setCameraSelections((current) => ({ ...current, [cameraId]: result }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const setAssignmentGrace = async (value: number) => {
    try {
      const next = await window.api.invoke('watcher:setWirelessAssignmentGrace', {
        projectId,
        graceMs: value,
      })
      setGraceMs(next)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value)
    } catch {
      setError('Clipboard access failed. Select and copy the connection details manually.')
    }
  }

  return (
    <section className="rounded-md border border-slate-200 bg-white">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left"
        aria-expanded={open}
      >
        <span className="flex min-w-0 items-center gap-2">
          <Wifi className="size-4 shrink-0 text-teal-700" />
          <span className="truncate text-[10px] font-bold uppercase tracking-wider text-slate-700">
            Nikon Wireless Spool
          </span>
        </span>
        <span className={cn(
          'rounded-full px-2 py-0.5 text-[9px] font-bold uppercase tracking-wide',
          active ? 'bg-teal-100 text-teal-800' : 'bg-slate-100 text-slate-500',
        )}>
          {active ? 'Receiving' : 'Stopped'}
        </span>
      </button>

      {open && (
        <div className="space-y-3 border-t border-slate-100 px-3 py-3">
          <p className="text-[11px] leading-relaxed text-slate-600">
            Receive JPEGs from one or more Nikon Z cameras over the shoot network.
            Each camera gets its own login, student-selection timeline, and QR sequence.
          </p>
          <ol className="list-decimal space-y-1 pl-4 text-[10px] leading-relaxed text-slate-600">
            <li>Connect the Mac and cameras to the same private Wi-Fi router.</li>
            <li>On each camera, create an FTP profile using this Mac address and port 2121.</li>
            <li>Enter that camera’s username and password; enable Passive mode and Auto upload.</li>
            <li>Set transfer to JPEG primary and keep recording originals to the camera card.</li>
          </ol>
          <p className="text-[9px] text-slate-400">
            Wireless Spool requires a body with built-in FTP; first-generation Nikon Z6/Z7 bodies use USB. Keep camera clocks synchronized. Missing EXIF, clock skew, or a selection-boundary capture goes to manual review.
          </p>

          {!active ? (
            <>
              <label className="block text-[10px] font-semibold text-slate-600">
                This Mac’s private network address
                <select
                  value={address}
                  onChange={(event) => setAddress(event.target.value)}
                  className="mt-1 h-9 w-full rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-800"
                  disabled={addresses.length === 0}
                >
                  {addresses.length === 0 && <option value="">No private IPv4 network found</option>}
                  {addresses.map((item) => (
                    <option key={`${item.name}-${item.address}`} value={item.address}>
                      {item.address} — {item.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-[10px] font-semibold text-slate-600">
                Number of cameras
                <select
                  value={cameraCount}
                  onChange={(event) => updateCameraCount(Number(event.target.value))}
                  className="mt-1 h-9 w-full rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-800"
                >
                  {[1, 2, 3, 4].map((count) => <option key={count} value={count}>{count}</option>)}
                </select>
              </label>
              <div className="space-y-2">
                {labels.slice(0, cameraCount).map((label, index) => (
                  <label key={index} className="block text-[10px] font-semibold text-slate-600">
                    Camera {index + 1} label
                    <Input
                      value={label}
                      maxLength={40}
                      onChange={(event) => setLabels((current) =>
                        current.map((value, currentIndex) =>
                          currentIndex === index ? event.target.value : value))}
                      className="mt-1 h-8 text-xs"
                    />
                  </label>
                ))}
              </div>
              <Button
                size="sm"
                onClick={() => void start()}
                disabled={starting || finished || !hasWatchFolder || !address}
                className="h-9 w-full bg-teal-700 text-xs text-white hover:bg-teal-800"
              >
                <Radio className="mr-2 size-3.5" />
                {starting ? 'Starting receiver…' : 'Start Wireless Spool'}
              </Button>
              {!hasWatchFolder && (
                <p className="text-[10px] text-amber-700">Set a project Watch Folder first.</p>
              )}
              {finished && (
                <p className="text-[10px] text-amber-700">Finished projects cannot receive new captures.</p>
              )}
            </>
          ) : (
            <div className="space-y-3">
              <label className="block text-[10px] font-semibold text-slate-600">
                Late-transfer safety window
                <select
                  value={graceMs}
                  onChange={(event) => void setAssignmentGrace(Number(event.target.value))}
                  className="mt-1 h-9 w-full rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-800"
                >
                  {[15_000, 30_000, 45_000, 60_000].map((value) => (
                    <option key={value} value={value}>{value / 1000} seconds</option>
                  ))}
                </select>
              </label>
              <div className="rounded-md bg-teal-50 p-2.5 text-[11px] text-teal-950">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">FTP server</span>
                  <button
                    type="button"
                    onClick={() => void copy(`${status.address}:${status.port}`)}
                    className="inline-flex items-center gap-1 rounded px-2 py-1 text-[10px] font-semibold hover:bg-teal-100"
                  >
                    <Copy className="size-3" /> Copy
                  </button>
                </div>
                <p className="mt-1 select-all font-mono">{status.address}:{status.port}</p>
                <p className="mt-1 text-[10px] text-teal-800">Passive ports {status.passivePortRange}</p>
              </div>
              <p className="text-[9px] text-slate-500">
                These credentials expire when Wireless Spool stops. Re-enter the new credentials in each camera after restarting it.
              </p>
              {status.cameras.map((camera) => {
                const credential = status.credentials.find((item) => item.id === camera.id)
                if (!credential) return null
                const lastActivity = camera.lastSeenAt ? Date.parse(camera.lastSeenAt) : null
                const stale = !camera.connected
                  && lastActivity !== null
                  && clockNow - lastActivity > 60_000
                return (
                  <div key={camera.id} className="rounded-md border border-slate-200 p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5 text-[11px] font-semibold text-slate-800">
                        <Camera className="size-3.5 shrink-0 text-teal-700" />
                        <span className="truncate">{camera.label}</span>
                      </span>
                      <span className={cn(
                        'rounded-full px-2 py-0.5 text-[9px] font-bold uppercase',
                        camera.connected ? 'bg-teal-100 text-teal-800' : 'bg-slate-100 text-slate-500',
                      )}>
                        {camera.connected ? 'FTP connected' : 'Waiting for FTP'}
                      </span>
                    </div>
                    <label className="mt-2 block text-[10px] font-semibold text-slate-600">
                      Student selection for this camera
                      <select
                        value={cameraSelections[camera.id]?.mode === 'selection'
                          ? String(cameraSelections[camera.id]?.studentId ?? '')
                          : ''}
                        onChange={(event) => void setCameraStudent(camera.id, event.target.value)}
                        className="mt-1 h-9 w-full rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-800"
                      >
                        <option value="">Use QR markers</option>
                        {students.map((student) => (
                          <option key={student.id} value={student.id}>
                            {student.className ? `${student.className} · ` : ''}
                            {student.firstName} {student.lastName}
                          </option>
                        ))}
                      </select>
                    </label>
                    <div className="mt-2 grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-1 text-[10px]">
                      <span className="text-slate-500">Username</span>
                      <span className="select-all font-mono text-slate-800">{credential.username}</span>
                      <span className="text-slate-500">Password</span>
                      <span className="select-all font-mono text-slate-800">{credential.password}</span>
                    </div>
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <span className="truncate text-[10px] text-slate-500">
                        {camera.lastFileName
                          ? `${camera.lastFileName} · ${camera.receivedCount} received`
                          : 'No photos received yet'}
                      </span>
                      <button
                        type="button"
                        onClick={() => void copy(
                          `Server: ${status.address}:${status.port}\nUsername: ${credential.username}\nPassword: ${credential.password}\nTransfer mode: Passive`,
                        )}
                        className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-[10px] font-semibold text-slate-600 hover:bg-slate-100"
                      >
                        <Copy className="size-3" /> Copy settings
                      </button>
                    </div>
                    {camera.lastSeenAt && (
                      <p className="mt-1 text-[9px] text-slate-400">
                        Last FTP activity {new Date(camera.lastSeenAt).toLocaleString()}
                      </p>
                    )}
                    {camera.lastFileAt && (
                      <p className="mt-1 text-[9px] text-slate-500">
                        Last file received {new Date(camera.lastFileAt).toLocaleString()}
                      </p>
                    )}
                    {camera.errorCount > 0 && (
                      <p className="mt-1 text-[9px] text-red-700">
                        {camera.errorCount} transfer error{camera.errorCount === 1 ? '' : 's'} this session.
                      </p>
                    )}
                    {stale && (
                      <p role="status" className="mt-1 flex items-center gap-1 text-[9px] text-amber-800">
                        <AlertTriangle className="size-3" />
                        No FTP activity for over a minute. Check the camera if it should be sending.
                      </p>
                    )}
                  </div>
                )
              })}
              <Button size="sm" variant="outline" onClick={() => void stop()} className="h-9 w-full text-xs">
                <Square className="mr-2 size-3 fill-current" /> Stop receiver
              </Button>
            </div>
          )}

          <div className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-2.5 text-[10px] leading-relaxed text-amber-950">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>
              FTP is unencrypted. Use a private, password-protected shoot network only.
              Do not forward these ports to the internet. The receiver accepts JPEG uploads only.
            </span>
          </div>
          <div className="flex items-center gap-1.5 text-[9px] text-slate-400">
            <ShieldCheck className="size-3" />
            Separate camera folders; no overwrite on filename collisions.
          </div>
          {!watcherRunning && !active && hasWatchFolder && (
            <p className="text-[10px] text-slate-500">
              Starting the receiver also starts this project’s Watch Folder.
            </p>
          )}
          {error && <p role="alert" className="text-[10px] text-red-700">{error}</p>}
          {status.error && active && <p role="alert" className="text-[10px] text-red-700">{status.error}</p>}
        </div>
      )}
    </section>
  )
}
