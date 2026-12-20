import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect, type Socket } from 'node:net'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  isPrivateIpv4,
  listLanIpv4Addresses,
  makeWirelessCameraCredentials,
  sanitizeCameraLabel,
  WirelessSpoolReceiver,
} from '../src/main/lib/wirelessSpool.ts'

const CONTROL_PORT = 21221
const PASSIVE_PORT_MIN = 52200
const PASSIVE_PORT_MAX = 52210

class FtpTestClient {
  private buffer = ''
  private waiters: Array<(line: string) => void> = []
  private readonly socket: Socket

  private constructor(socket: Socket) {
    this.socket = socket
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      this.buffer += chunk
      this.flushLines()
    })
  }

  static async open(): Promise<FtpTestClient> {
    const socket = connect(CONTROL_PORT, '127.0.0.1')
    await once(socket, 'connect')
    const client = new FtpTestClient(socket)
    const greeting = await client.reply()
    assert.match(greeting, /^220/)
    return client
  }

  async command(value: string): Promise<string> {
    this.socket.write(`${value}\r\n`)
    return this.reply()
  }

  async login(username: string, password: string): Promise<void> {
    assert.match(await this.command(`USER ${username}`), /^331/)
    assert.match(await this.command(`PASS ${password}`), /^230/)
  }

  async upload(
    filename: string,
    bytes: Buffer,
    beforeFinish?: () => Promise<void>,
  ): Promise<string> {
    const epsv = await this.command('EPSV')
    const match = epsv.match(/\(\|\|\|(\d+)\|\)/)
    assert.ok(match, `Expected EPSV port in response: ${epsv}`)
    const data = connect(Number(match[1]), '127.0.0.1')
    await once(data, 'connect')
    const preliminary = await this.command(`STOR ${filename}`)
    assert.match(preliminary, /^150/)
    data.write(bytes)
    if (beforeFinish) await beforeFinish()
    data.end()
    await once(data, 'close')
    const completion = await this.reply()
    assert.match(completion, /^226/)
    return completion
  }

  close(): void {
    this.socket.end()
  }

  destroy(): void {
    this.socket.destroy()
  }

  private async reply(): Promise<string> {
    const first = await this.readLine()
    const multilineCode = first.match(/^(\d{3})-/)?.[1]
    if (!multilineCode) return first
    const lines = [first]
    while (true) {
      const line = await this.readLine()
      lines.push(line)
      if (line.startsWith(`${multilineCode} `)) return lines.join('\n')
    }
  }

  private readLine(): Promise<string> {
    const line = this.takeLine()
    if (line !== null) return Promise.resolve(line)
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  private takeLine(): string | null {
    const end = this.buffer.indexOf('\r\n')
    if (end < 0) return null
    const line = this.buffer.slice(0, end)
    this.buffer = this.buffer.slice(end + 2)
    return line
  }

  private flushLines(): void {
    while (this.waiters.length > 0) {
      const line = this.takeLine()
      if (line === null) return
      this.waiters.shift()?.(line)
    }
  }
}

test('private LAN address filtering excludes loopback, public, and malformed addresses', () => {
  assert.equal(isPrivateIpv4('10.0.0.1'), true)
  assert.equal(isPrivateIpv4('172.31.255.254'), true)
  assert.equal(isPrivateIpv4('192.168.1.12'), true)
  assert.equal(isPrivateIpv4('172.32.0.1'), false)
  assert.equal(isPrivateIpv4('8.8.8.8'), false)
  assert.equal(isPrivateIpv4('127.0.0.1'), false)
  assert.equal(isPrivateIpv4('192.168.1.999'), false)
  assert.deepEqual(listLanIpv4Addresses({
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true, netmask: '255.0.0.0', mac: '00:00:00:00:00:00', cidr: '127.0.0.1/8' }],
    wifi: [{ address: '192.168.1.20', family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '00:00:00:00:00:01', cidr: '192.168.1.20/24' }],
    public: [{ address: '8.8.8.8', family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '00:00:00:00:00:02', cidr: '8.8.8.8/24' }],
  }), [{ name: 'wifi', address: '192.168.1.20' }])
})

test('camera credentials are unique, bounded, and labels are safe', () => {
  const credentials = makeWirelessCameraCredentials(['Nikon Z9', 'Nikon Z6', 'Nikon Z7'])
  assert.deepEqual(credentials.map((item) => item.id), ['cam1', 'cam2', 'cam3'])
  assert.equal(new Set(credentials.map((item) => item.username)).size, 3)
  assert.equal(new Set(credentials.map((item) => item.password)).size, 3)
  assert.ok(credentials.every((item) => item.password.length >= 20))
  assert.equal(sanitizeCameraLabel('  Nikon\u0000 Z9  ', 0), 'Nikon Z9')
  assert.equal(sanitizeCameraLabel(' \n ', 1), 'Camera 2')
})

test('FTP receiver accepts isolated camera uploads, rejects wrong credentials, and deduplicates retries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wireless-spool-test-'))
  const jpegFolder = join(root, 'JPEG')
  const clients: FtpTestClient[] = []
  let keepAwakeStarts = 0
  let keepAwakeStops = 0
  const receiver = new WirelessSpoolReceiver(
    { start: () => ++keepAwakeStarts, stop: () => { keepAwakeStops++ } },
    () => undefined,
    {
      controlPort: CONTROL_PORT,
      passivePortMin: PASSIVE_PORT_MIN,
      passivePortMax: PASSIVE_PORT_MAX,
      timeoutMs: 1000,
      allowLoopbackForTests: true,
    },
  )
  t.after(async () => {
    for (const client of clients) client.destroy()
    await new Promise((resolve) => setTimeout(resolve, 50))
    await receiver.stop().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  })

  const started = await receiver.start({
    projectId: 42,
    address: '127.0.0.1',
    jpegFolder,
    cameras: [{ label: 'Nikon Z9' }, { label: 'Nikon Z6' }, { label: 'Nikon Z7' }],
  })
  assert.equal(started.running, true)
  assert.equal(started.cameras.length, 3)
  assert.equal(started.port, CONTROL_PORT)
  assert.equal(keepAwakeStarts, 1)

  const invalid = await FtpTestClient.open()
  clients.push(invalid)
  assert.match(await invalid.command(`USER ${started.credentials[0].username}`), /^331/)
  assert.match(await invalid.command('PASS incorrect'), /^530/)
  invalid.close()

  const first = await FtpTestClient.open()
  const second = await FtpTestClient.open()
  clients.push(first, second)
  await first.login(started.credentials[0].username, started.credentials[0].password)
  await second.login(started.credentials[1].username, started.credentials[1].password)
  assert.match(await first.command('LIST'), /^5\d\d/)
  assert.match(await first.command('RETR DSC_0001.JPG'), /^5\d\d/)
  assert.match(await first.command('DELE DSC_0001.JPG'), /^5\d\d/)
  const photoA = Buffer.from('nikon-z9-photo')
  const photoB = Buffer.from('nikon-z6-photo')
  await Promise.all([
    first.upload('DSC_0001.JPG', photoA, async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      await assert.rejects(readdir(join(jpegFolder, 'Wireless Spool', 'cam1')), {
        code: 'ENOENT',
      })
    }),
    second.upload('DSC_0001.JPG', photoB),
  ])
  const collision = Buffer.from('nikon-z9-different-frame')
  await first.upload('DSC_0001.JPG', collision)
  await first.upload('DSC_0001.JPG', photoA)
  first.close()
  second.close()
  const reconnected = await FtpTestClient.open()
  clients.push(reconnected)
  await reconnected.login(started.credentials[0].username, started.credentials[0].password)
  const afterReconnect = Buffer.from('nikon-z9-after-reconnect')
  await reconnected.upload('DSC_0002.JPG', afterReconnect)
  reconnected.close()

  const cameraOne = join(jpegFolder, 'Wireless Spool', 'cam1')
  const cameraTwo = join(jpegFolder, 'Wireless Spool', 'cam2')
  const firstFiles = await readdir(cameraOne)
  const secondFiles = await readdir(cameraTwo)
  assert.deepEqual(firstFiles.sort(), ['DSC_0001.JPG', 'DSC_0001_2.JPG', 'DSC_0002.JPG'])
  assert.deepEqual(secondFiles, ['DSC_0001.JPG'])
  assert.deepEqual(await readFile(join(cameraOne, firstFiles[0])), photoA)
  assert.deepEqual(await readFile(join(cameraOne, 'DSC_0001_2.JPG')), collision)
  assert.deepEqual(await readFile(join(cameraOne, 'DSC_0002.JPG')), afterReconnect)
  assert.deepEqual(await readFile(join(cameraTwo, secondFiles[0])), photoB)
  const finalStatus = receiver.getStatus()
  assert.equal(finalStatus.cameras[0].receivedCount, 3)
  assert.equal(finalStatus.cameras[1].receivedCount, 1)
  assert.equal(finalStatus.cameras[2].receivedCount, 0)

  await receiver.stop()
  assert.equal(receiver.getStatus().running, false)
  assert.equal(keepAwakeStops, 1)
  const persistedLog = await readFile(join(root, 'Wireless Spool', 'events.jsonl'), 'utf8')
  assert.equal(persistedLog.split('\n').filter(Boolean).length, 5)

  const restarted = new WirelessSpoolReceiver(
    { start: () => ++keepAwakeStarts, stop: () => { keepAwakeStops++ } },
    () => undefined,
    {
      controlPort: CONTROL_PORT,
      passivePortMin: PASSIVE_PORT_MIN,
      passivePortMax: PASSIVE_PORT_MAX,
      timeoutMs: 1000,
      allowLoopbackForTests: true,
    },
  )
  const restartedStatus = await restarted.start({
    projectId: 42,
    address: '127.0.0.1',
    jpegFolder,
    cameras: [{ label: 'Nikon Z9' }],
  })
  assert.equal(restartedStatus.running, true)
  assert.equal(restartedStatus.cameras[0].receivedCount, 0)
  assert.notEqual(restartedStatus.credentials[0].password, started.credentials[0].password)
  const retry = await FtpTestClient.open()
  clients.push(retry)
  await retry.login(restartedStatus.credentials[0].username, restartedStatus.credentials[0].password)
  await retry.upload('DSC_0001.JPG', photoA)
  retry.close()
  assert.equal(restarted.getStatus().cameras[0].receivedCount, 0)
  assert.deepEqual((await readdir(cameraOne)).sort(), ['DSC_0001.JPG', 'DSC_0001_2.JPG', 'DSC_0002.JPG'])
  await restarted.stop()
  const logAfterRestartRetry = await readFile(join(root, 'Wireless Spool', 'events.jsonl'), 'utf8')
  assert.equal(logAfterRestartRetry.split('\n').filter(Boolean).length, 6)
})
