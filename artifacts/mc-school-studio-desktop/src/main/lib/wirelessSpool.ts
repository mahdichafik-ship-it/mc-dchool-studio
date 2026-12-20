import FtpServer, { FileSystem, type FtpServerOptions } from '@electerm/ftp-srv'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { appendFile, link, mkdir, readFile, unlink } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { basename, dirname, extname, join, parse, resolve } from 'node:path'
import { Writable } from 'node:stream'

export const WIRELESS_SPOOL_FOLDER = 'Wireless Spool'
export const WIRELESS_FTP_PORT = 2121
export const WIRELESS_PASV_MIN_PORT = 50000
export const WIRELESS_PASV_MAX_PORT = 50100
export const MAX_WIRELESS_CAMERAS = 4

export interface LanAddress {
  name: string
  address: string
}

export interface WirelessCameraCredential {
  id: string
  label: string
  username: string
  password: string
}

export interface WirelessCameraStatus {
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

export interface WirelessSpoolStatus {
  running: boolean
  projectId: number | null
  address: string | null
  port: number
  passivePortRange: string
  startedAt: string | null
  cameras: WirelessCameraStatus[]
  credentials: WirelessCameraCredential[]
  error: string | null
}

export interface WirelessCameraInput {
  label: string
}

export interface WirelessSpoolStartInput {
  projectId: number
  address: string
  jpegFolder: string
  cameras: WirelessCameraInput[]
}

export interface WirelessSpoolEvent {
  at: string
  cameraId: string
  username: string
  filename: string
  size: number
  destination: string
  sha256: string
  outcome: 'received' | 'duplicate'
}

export interface WirelessSpoolReceiverOptions {
  controlPort?: number
  passivePortMin?: number
  passivePortMax?: number
  timeoutMs?: number
  /** Test-only loopback binding. Production IPC never enables this option. */
  allowLoopbackForTests?: boolean
}

export function listLanIpv4Addresses(
  interfaces: NodeJS.Dict<NodeJS.NetworkInterfaceInfo[]> = networkInterfaces(),
): LanAddress[] {
  const results: LanAddress[] = []
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || (entry.family !== 'IPv4' && entry.family !== 4)) continue
      if (!isPrivateIpv4(entry.address)) continue
      results.push({ name, address: entry.address })
    }
  }
  return results.sort((a, b) => a.name.localeCompare(b.name) || a.address.localeCompare(b.address))
}

export function isPrivateIpv4(address: string): boolean {
  const octets = address.split('.').map(Number)
  if (
    octets.length !== 4
    || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
  ) return false
  return octets[0] === 10
    || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
    || (octets[0] === 192 && octets[1] === 168)
}

export function sanitizeCameraLabel(value: string, index: number): string {
  const label = value.trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 40)
  return label || `Camera ${index + 1}`
}

export function makeWirelessCameraCredentials(
  labels: string[],
  random: (bytes: number) => Buffer = randomBytes,
): WirelessCameraCredential[] {
  return labels.map((rawLabel, index) => {
    const id = `cam${index + 1}`
    const username = `vc_${id}_${random(3).toString('hex')}`
    const password = random(18).toString('base64url')
    return {
      id,
      label: sanitizeCameraLabel(rawLabel, index),
      username,
      password,
    }
  })
}

const FTP_ALLOWED_COMMANDS = [
  'USER',
  'PASS',
  'SYST',
  'FEAT',
  'OPTS',
  'PWD',
  'CWD',
  'TYPE',
  'PASV',
  'EPSV',
  'STOR',
  'QUIT',
  'NOOP',
  'MODE',
  'STRU',
  'ABOR',
]

const silentLogger = {
  child: () => silentLogger,
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  fatal: () => undefined,
}

interface CommitOptions {
  stagingFolder: string
  jpegFolder: string
  camera: WirelessCameraCredential
  onCommitted: (event: WirelessSpoolEvent) => Promise<void>
  onError: (cameraId: string, error: Error) => void
  isDuplicate: (cameraId: string, filename: string, size: number, sha256: string) => boolean
  serializePromotion: <T>(action: () => Promise<T>) => Promise<T>
}

class AtomicWirelessUpload extends Writable {
  private size = 0
  private readonly hash = createHash('sha256')
  private settled = false
  private readonly fileStream
  private readonly tempPath: string
  private readonly filename: string
  private readonly options: CommitOptions

  constructor(
    tempPath: string,
    filename: string,
    options: CommitOptions,
  ) {
    super()
    this.tempPath = tempPath
    this.filename = filename
    this.options = options
    this.fileStream = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 })
    this.fileStream.on('error', (error) => this.destroy(error))
  }

  override _write(chunk: Buffer, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)
    this.size += bytes.length
    this.hash.update(bytes)
    this.fileStream.write(bytes, callback)
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.fileStream.once('error', callback)
    this.fileStream.once('finish', () => {
      void this.promote()
        .then(() => callback())
        .catch((error: unknown) => callback(asError(error)))
    })
    this.fileStream.end()
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (error && !this.settled) {
      this.settled = true
      this.fileStream.destroy()
      void unlink(this.tempPath).catch(() => undefined)
      this.options.onError(this.options.camera.id, error)
    }
    callback(error)
  }

  private async promote(): Promise<void> {
    await this.options.serializePromotion(async () => this.promoteSerially())
  }

  private async promoteSerially(): Promise<void> {
    const sha256 = this.hash.digest('hex')
    if (this.options.isDuplicate(this.options.camera.id, this.filename, this.size, sha256)) {
      await unlink(this.tempPath)
      await this.options.onCommitted({
        at: new Date().toISOString(),
        cameraId: this.options.camera.id,
        username: this.options.camera.username,
        filename: this.filename,
        size: this.size,
        destination: '',
        sha256,
        outcome: 'duplicate',
      })
      this.settled = true
      return
    }

    const folder = join(this.options.jpegFolder, WIRELESS_SPOOL_FOLDER, this.options.camera.id)
    await mkdir(folder, { recursive: true })
    const parsed = parse(this.filename)
    let suffix = 1
    let destination = ''
    while (true) {
      const name = suffix === 1
        ? this.filename
        : `${parsed.name}_${suffix}${parsed.ext}`
      destination = join(folder, name)
      try {
        // Hard-linking the completed staging file makes promotion atomic and
        // fails rather than overwriting a pre-existing camera file.
        await link(this.tempPath, destination)
        break
      } catch (error) {
        if (isAlreadyExists(error)) {
          suffix++
          continue
        }
        throw error
      }
    }
    try {
      await this.options.onCommitted({
        at: new Date().toISOString(),
        cameraId: this.options.camera.id,
        username: this.options.camera.username,
        // Keep the camera's original name in the event key so identical
        // retransmissions remain idempotent even when the stored file gets a
        // collision suffix on disk.
        filename: this.filename,
        size: this.size,
        destination,
        sha256,
        outcome: 'received',
      })
    } catch (error) {
      await unlink(destination).catch(() => undefined)
      throw error
    }
    this.settled = true
    await unlink(this.tempPath).catch(() => undefined)
  }
}

class WirelessUploadFileSystem extends FileSystem {
  private readonly commitOptions: CommitOptions

  constructor(
    connection: ConstructorParameters<typeof FileSystem>[0],
    commitOptions: CommitOptions,
  ) {
    super(connection, { root: commitOptions.stagingFolder })
    this.commitOptions = commitOptions
  }

  override write(fileName: string): { stream: ReturnType<typeof createWriteStream>; clientPath: string } {
    const filename = safeJpegFilename(fileName)
    const tempPath = join(
      this.commitOptions.stagingFolder,
      `${this.commitOptions.camera.id}-${randomBytes(16).toString('hex')}.part`,
    )
    const stream = new AtomicWirelessUpload(tempPath, filename, this.commitOptions)
    return { stream: stream as ReturnType<typeof createWriteStream>, clientPath: `/${filename}` }
  }

  override async read(): Promise<never> {
    throw new Error('Downloads are disabled for Wireless Spool accounts')
  }

  override async delete(): Promise<never> {
    throw new Error('Delete is disabled for Wireless Spool accounts')
  }

  override async list(): Promise<never> {
    throw new Error('Directory listing is disabled for Wireless Spool accounts')
  }
}

function safeJpegFilename(input: string): string {
  const normalized = input.replace(/\\/g, '/')
  const filename = basename(normalized)
  if (
    !filename
    || filename === '.'
    || filename === '..'
    || filename.startsWith('.')
    || /[\u0000-\u001f\u007f]/.test(filename)
    || !['.jpg', '.jpeg'].includes(extname(filename).toLocaleLowerCase())
  ) {
    throw new Error('Wireless Spool accepts JPEG files only')
  }
  return filename.slice(0, 180)
}

function isAlreadyExists(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

export class WirelessSpoolReceiver {
  private server: FtpServer | null = null
  private powerSaveBlockerId: number | null = null
  private credentials: WirelessCameraCredential[] = []
  private activeConnections = new Map<string, Set<object>>()
  private duplicateKeys = new Set<string>()
  private logTail: Promise<void> = Promise.resolve()
  private promotionTail: Promise<void> = Promise.resolve()
  private status: WirelessSpoolStatus = emptyStatus()
  private readonly keepAwake: {
    start: () => number
    stop: (id: number) => void
  }
  private readonly onStatus: (status: WirelessSpoolStatus) => void
  private readonly options: WirelessSpoolReceiverOptions

  constructor(
    keepAwake: {
      start: () => number
      stop: (id: number) => void
    },
    onStatus: (status: WirelessSpoolStatus) => void,
    options: WirelessSpoolReceiverOptions = {},
  ) {
    this.keepAwake = keepAwake
    this.onStatus = onStatus
    this.options = options
  }

  getStatus(): WirelessSpoolStatus {
    return structuredClone(this.status)
  }

  async start(input: WirelessSpoolStartInput): Promise<WirelessSpoolStatus> {
    if (this.server) throw new Error('Wireless Spool is already running')
    if (!Number.isInteger(input.projectId) || input.projectId < 1) {
      throw new Error('Choose a valid project before starting Wireless Spool')
    }
    const isLoopbackTest = this.options.allowLoopbackForTests === true
      && input.address === '127.0.0.1'
    if (!isPrivateIpv4(input.address) && !isLoopbackTest) {
      throw new Error('Choose a private local IPv4 address on the camera network')
    }
    if (input.cameras.length < 1 || input.cameras.length > MAX_WIRELESS_CAMERAS) {
      throw new Error(`Choose between 1 and ${MAX_WIRELESS_CAMERAS} camera accounts`)
    }
    if (
      !Number.isInteger(this.options.controlPort ?? WIRELESS_FTP_PORT)
      || (this.options.controlPort ?? WIRELESS_FTP_PORT) < 1024
      || !Number.isInteger(this.options.passivePortMin ?? WIRELESS_PASV_MIN_PORT)
      || !Number.isInteger(this.options.passivePortMax ?? WIRELESS_PASV_MAX_PORT)
      || (this.options.passivePortMin ?? WIRELESS_PASV_MIN_PORT) < 1024
      || (this.options.passivePortMax ?? WIRELESS_PASV_MAX_PORT) < (this.options.passivePortMin ?? WIRELESS_PASV_MIN_PORT)
      || (this.options.passivePortMax ?? WIRELESS_PASV_MAX_PORT) > 65535
    ) {
      throw new Error('Wireless Spool ports must be valid unprivileged TCP ports')
    }
    if (input.cameras.some((camera) => !camera || typeof camera.label !== 'string')) {
      throw new Error('Each camera needs a text label')
    }
    if (typeof input.jpegFolder !== 'string' || !input.jpegFolder.trim()) {
      throw new Error('A project JPEG spool folder is required')
    }
    const jpegFolder = resolve(input.jpegFolder)

    const credentials = makeWirelessCameraCredentials(input.cameras.map((camera) => camera.label))
    const stagingFolder = join(jpegFolder, '..', '.WirelessSpoolStaging')
    const logPath = join(jpegFolder, '..', 'Wireless Spool', 'events.jsonl')
    await Promise.all([
      mkdir(stagingFolder, { recursive: true }),
      mkdir(join(jpegFolder, WIRELESS_SPOOL_FOLDER), { recursive: true }),
      mkdir(dirname(logPath), { recursive: true }),
    ])
    await this.loadDuplicateIndex(logPath)

    const cameras = credentials.map((camera) => ({
      id: camera.id,
      label: camera.label,
      username: camera.username,
      connected: false,
      lastSeenAt: null,
      lastFileName: null,
      lastFileAt: null,
      receivedCount: 0,
      errorCount: 0,
    }))
    const credentialByUsername = new Map(credentials.map((camera) => [camera.username, camera]))
    this.credentials = credentials
    this.activeConnections.clear()
    this.logTail = Promise.resolve()
    this.promotionTail = Promise.resolve()

    const serverOptions: FtpServerOptions = {
      url: `ftp://${input.address}:${this.options.controlPort ?? WIRELESS_FTP_PORT}`,
      pasv_url: input.address,
      pasv_min: this.options.passivePortMin ?? WIRELESS_PASV_MIN_PORT,
      pasv_max: this.options.passivePortMax ?? WIRELESS_PASV_MAX_PORT,
      anonymous: false,
      whitelist: FTP_ALLOWED_COMMANDS,
      timeout: this.options.timeoutMs ?? 120_000,
      endOnProcessSignal: false,
      log: silentLogger,
      greeting: 'Volume Capture Wireless Spool',
    }
    const server = new FtpServer(serverOptions)
    this.server = server
    this.status = {
      running: false,
      projectId: input.projectId,
      address: input.address,
      port: this.options.controlPort ?? WIRELESS_FTP_PORT,
      passivePortRange: `${this.options.passivePortMin ?? WIRELESS_PASV_MIN_PORT}-${this.options.passivePortMax ?? WIRELESS_PASV_MAX_PORT}`,
      startedAt: null,
      cameras,
      credentials: structuredClone(credentials),
      error: null,
    }

    server.on('login', ({ connection, username, password }, resolveLogin, rejectLogin) => {
      const camera = credentialByUsername.get(username)
      if (!camera || !safeEqual(camera.password, password)) {
        rejectLogin(new Error('Invalid Wireless Spool credentials'))
        return
      }
      const connections = this.activeConnections.get(camera.id) ?? new Set<object>()
      connections.add(connection)
      this.activeConnections.set(camera.id, connections)
      this.updateCamera(camera.id, (current) => ({
        ...current,
        connected: true,
        lastSeenAt: new Date().toISOString(),
      }))
      resolveLogin({
        fs: new WirelessUploadFileSystem(connection, {
          stagingFolder,
          jpegFolder,
          camera,
          onCommitted: (event) => this.recordEvent(logPath, event),
          onError: (cameraId, error) => this.markCameraError(cameraId, error),
          isDuplicate: (cameraId, filename, size, sha256) =>
            this.duplicateKeys.has(duplicateKey(cameraId, filename, size, sha256)),
          serializePromotion: (action) => this.serializePromotion(action),
        }),
        whitelist: FTP_ALLOWED_COMMANDS,
      })
    })
    server.on('disconnect', ({ connection }) => {
      for (const camera of credentials) {
        const connections = this.activeConnections.get(camera.id)
        connections?.delete(connection)
        if (connections?.size === 0) {
          this.updateCamera(camera.id, (current) => ({ ...current, connected: false }))
        }
      }
    })
    server.on('client-error', ({ error }) => {
      this.setError(asError(error).message)
    })
    server.on('server-error', ({ error }) => {
      this.setError(asError(error).message)
    })

    let listening = false
    try {
      await server.listen()
      listening = true
      this.powerSaveBlockerId = this.keepAwake.start()
      this.status = {
        ...this.status,
        running: true,
        startedAt: new Date().toISOString(),
      }
      this.publishStatus()
      return this.getStatus()
    } catch (error) {
      if (listening) await server.close().catch(() => undefined)
      if (this.powerSaveBlockerId !== null) {
        this.keepAwake.stop(this.powerSaveBlockerId)
        this.powerSaveBlockerId = null
      }
      this.server = null
      this.credentials = []
      this.status = { ...emptyStatus(), error: asError(error).message }
      this.publishStatus()
      throw error
    }
  }

  async stop(): Promise<WirelessSpoolStatus> {
    const server = this.server
    this.server = null
    try {
      if (server) {
        // ftp-srv uses this timeout only to bound graceful connection close,
        // but its timeout promise is not cleared after a normal close. Lower
        // it during shutdown so stale timers cannot keep the desktop alive.
        server.options.timeout = Math.min(server.options.timeout ?? 1_000, 1_000)
        await server.close()
      }
    } finally {
      if (this.powerSaveBlockerId !== null) {
        this.keepAwake.stop(this.powerSaveBlockerId)
        this.powerSaveBlockerId = null
      }
    }
    await this.logTail
    this.credentials = []
    this.activeConnections.clear()
    this.status = emptyStatus()
    this.publishStatus()
    return this.getStatus()
  }

  private async loadDuplicateIndex(logPath: string): Promise<void> {
    this.duplicateKeys.clear()
    let raw = ''
    try {
      raw = await readFile(logPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        const event = JSON.parse(line) as WirelessSpoolEvent
        if (event.outcome === 'received' || event.outcome === 'duplicate') {
          this.duplicateKeys.add(duplicateKey(
            event.cameraId,
            event.filename,
            event.size,
            event.sha256,
          ))
        }
      } catch {
        // A torn final log line is ignored; completed files remain on disk.
      }
    }
  }

  private recordEvent(logPath: string, event: WirelessSpoolEvent): Promise<void> {
    const serialized = `${JSON.stringify(event)}\n`
    const writeEvent = async () => {
      await appendFile(logPath, serialized, { mode: 0o600 })
      this.duplicateKeys.add(duplicateKey(
        event.cameraId,
        event.filename,
        event.size,
        event.sha256,
      ))
      if (event.outcome === 'received') {
        this.updateCamera(event.cameraId, (current) => ({
          ...current,
          lastSeenAt: event.at,
          lastFileAt: event.at,
          lastFileName: event.filename,
          receivedCount: current.receivedCount + 1,
        }))
      }
    }
    this.logTail = this.logTail.then(writeEvent, writeEvent)
    return this.logTail
  }

  private serializePromotion<T>(action: () => Promise<T>): Promise<T> {
    const result = this.promotionTail.then(action)
    this.promotionTail = result.then(() => undefined, () => undefined)
    return result
  }

  private markCameraError(cameraId: string, error: Error): void {
    this.updateCamera(cameraId, (current) => ({
      ...current,
      errorCount: current.errorCount + 1,
    }))
    this.setError(error.message)
  }

  private updateCamera(
    cameraId: string,
    update: (camera: WirelessCameraStatus) => WirelessCameraStatus,
  ): void {
    this.status = {
      ...this.status,
      cameras: this.status.cameras.map((camera) =>
        camera.id === cameraId ? update(camera) : camera),
    }
    this.publishStatus()
  }

  private setError(error: string): void {
    this.status = { ...this.status, error }
    this.publishStatus()
  }

  private publishStatus(): void {
    this.onStatus(this.getStatus())
  }
}

function duplicateKey(cameraId: string, filename: string, size: number, sha256: string): string {
  return `${cameraId}\0${filename.toLocaleLowerCase()}\0${size}\0${sha256}`
}

function emptyStatus(): WirelessSpoolStatus {
  return {
    running: false,
    projectId: null,
    address: null,
    port: WIRELESS_FTP_PORT,
    passivePortRange: `${WIRELESS_PASV_MIN_PORT}-${WIRELESS_PASV_MAX_PORT}`,
    startedAt: null,
    cameras: [],
    credentials: [],
    error: null,
  }
}
