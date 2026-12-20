import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { accessSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'

const appPath = process.env.APP_BUNDLE_PATH
const executable = process.env.APP_EXECUTABLE_PATH
const expectedArch = process.env.EXPECTED_ARCH
assert.equal(process.platform, 'darwin', 'Packaged macOS smoke must run on macOS.')
assert.ok(appPath, 'APP_BUNDLE_PATH must point to a packaged app.')
assert.ok(executable, 'APP_EXECUTABLE_PATH must point to the executable in the app bundle.')
assert.ok(expectedArch === 'x64' || expectedArch === 'arm64', 'EXPECTED_ARCH must be x64 or arm64.')

const macOSDirectory = join(appPath, 'Contents', 'MacOS')
const executableRelativePath = relative(macOSDirectory, executable)
assert.ok(
  executableRelativePath && !executableRelativePath.startsWith(`..${sep}`) && executableRelativePath !== '..',
  'APP_EXECUTABLE_PATH must be inside the app bundle.',
)
accessSync(executable)
const userDataDir = mkdtempSync(join(tmpdir(), 'volume-capture-qr-smoke-'))
let child
let childOutput = ''
let resolveExit
const exit = new Promise((resolve) => {
  resolveExit = resolve
})
const capture = (chunk) => {
  childOutput = `${childOutput}${chunk}`.slice(-12_000)
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  child = spawn(executable, [
    `--user-data-dir=${userDataDir}`,
    '--disable-gpu',
  ], {
    env: {
      ...process.env,
      CI: 'true',
      MC_SCHOOL_STUDIO_SMOKE_USER_DATA_DIR: userDataDir,
      MC_SCHOOL_STUDIO_SMOKE_SKIP_BROWSER: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  child.once('error', (error) => resolveExit({ error }))
  child.once('exit', (code, signal) => resolveExit({ code, signal }))

  const result = await Promise.race([
    exit.then((outcome) => ({ kind: 'exit', outcome })),
    delay(12_000).then(() => ({ kind: 'running' })),
  ])
  assert.equal(
    result.kind,
    'running',
    `Packaged app exited before its startup window completed: ${JSON.stringify(result)}\n${childOutput}`,
  )
  console.log(`Packaged ${expectedArch} app stayed running through startup and local DB initialization.`)
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM')
    const stopped = await Promise.race([exit, delay(5_000).then(() => null)])
    if (!stopped) {
      child.kill('SIGKILL')
      await Promise.race([exit, delay(2_000)])
    }
  }
  rmSync(userDataDir, { recursive: true, force: true })
}
