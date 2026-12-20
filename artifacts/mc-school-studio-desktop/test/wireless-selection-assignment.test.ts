import assert from 'node:assert/strict'
import test from 'node:test'
import {
  resolveWirelessStudentSelection,
  WIRELESS_SELECTION_BOUNDARY_MARGIN_MS,
  type WirelessStudentSelectionEvent,
} from '../src/main/lib/wirelessSelectionAssignment.ts'

const second = 1_000

function selection(
  id: number,
  cameraId: string,
  studentId: number | null,
  selectedAtMs: number,
): WirelessStudentSelectionEvent {
  return {
    id,
    cameraId,
    studentId,
    mode: studentId === null ? 'qr' : 'selection',
    selectedAtMs,
  }
}

function resolve(
  cameraId: string,
  capturedAtMs: number | null,
  events: WirelessStudentSelectionEvent[],
  receivedAtMs = 120 * second,
) {
  return resolveWirelessStudentSelection({
    cameraId,
    capturedAtMs,
    receivedAtMs,
    nowMs: receivedAtMs,
    events,
  })
}

test('late FTP arrivals map all portraits to the student selected at capture time', () => {
  const events = [
    selection(1, '*', 101, 10 * second),
    selection(2, '*', 202, 40 * second),
  ]
  const latePhotos = [15, 22, 35].map((seconds) =>
    resolve('cam1', seconds * second, events, 90 * second))
  const laterPhotos = [45, 52, 58].map((seconds) =>
    resolve('cam1', seconds * second, events, 90 * second))

  for (const decision of latePhotos) {
    assert.equal(decision.mode, 'selection')
    if (decision.mode === 'selection') assert.equal(decision.studentId, 101)
  }
  for (const decision of laterPhotos) {
    assert.equal(decision.mode, 'selection')
    if (decision.mode === 'selection') assert.equal(decision.studentId, 202)
  }
})

test('an EXIF timestamp exactly at a selection boundary is uncertain', () => {
  const boundary = 40 * second
  const result = resolve('cam1', boundary, [
    selection(1, '*', 101, 10 * second),
    selection(2, '*', 202, boundary),
  ])
  assert.equal(result.mode, 'uncertain')
  if (result.mode === 'uncertain') assert.match(result.reason, /safety margin/)
})

test('missing EXIF time never guesses a selected student', () => {
  const result = resolve('cam1', null, [selection(1, '*', 101, 10 * second)])
  assert.equal(result.mode, 'uncertain')
  if (result.mode === 'uncertain') assert.match(result.reason, /EXIF capture time/)
})

test('two cameras keep independent selections during interleaved delivery', () => {
  const events = [
    selection(1, 'cam1', 101, 10 * second),
    selection(2, 'cam2', 202, 11 * second),
    selection(3, 'cam1', 303, 40 * second),
    selection(4, 'cam2', 404, 41 * second),
  ]
  const cam1 = resolve('cam1', 20 * second, events)
  const cam2 = resolve('cam2', 20 * second, events)
  assert.equal(cam1.mode, 'selection')
  assert.equal(cam2.mode, 'selection')
  if (cam1.mode === 'selection') assert.equal(cam1.studentId, 101)
  if (cam2.mode === 'selection') assert.equal(cam2.studentId, 202)
})

test('a camera-specific student overrides the roster-wide selection for that camera', () => {
  const events = [
    selection(1, '*', 101, 10 * second),
    selection(2, 'cam2', 202, 15 * second),
  ]
  const cam1 = resolve('cam1', 25 * second, events)
  const cam2 = resolve('cam2', 25 * second, events)
  assert.equal(cam1.mode, 'selection')
  assert.equal(cam2.mode, 'selection')
  if (cam1.mode === 'selection') assert.equal(cam1.studentId, 101)
  if (cam2.mode === 'selection') assert.equal(cam2.studentId, 202)
})

test('clearing a selection explicitly returns that camera to QR mode', () => {
  const events = [
    selection(1, '*', 101, 10 * second),
    selection(2, 'cam1', null, 20 * second),
  ]
  const beforeClear = resolve('cam1', 15 * second, events)
  const afterClear = resolve('cam1', 25 * second, events)
  assert.equal(beforeClear.mode, 'selection')
  assert.equal(afterClear.mode, 'qr')
})

test('projects without selection history remain in QR mode', () => {
  assert.equal(resolve('cam1', 25 * second, []).mode, 'qr')
})

test('selection boundaries apply a configurable safety margin', () => {
  const boundary = 40 * second
  const result = resolveWirelessStudentSelection({
    cameraId: 'cam1',
    capturedAtMs: boundary + WIRELESS_SELECTION_BOUNDARY_MARGIN_MS - 1,
    receivedAtMs: 120 * second,
    nowMs: 120 * second,
    boundaryMarginMs: WIRELESS_SELECTION_BOUNDARY_MARGIN_MS,
    events: [
      selection(1, '*', 101, 10 * second),
      selection(2, '*', 202, boundary),
    ],
  })
  assert.equal(result.mode, 'uncertain')
})

test('an EXIF clock ahead of Mac receive time fails closed', () => {
  const result = resolve('cam1', 130 * second, [selection(1, '*', 101, 10 * second)], 120 * second)
  assert.equal(result.mode, 'uncertain')
  if (result.mode === 'uncertain') assert.match(result.reason, /camera clock/)
})

test('an implausibly old EXIF time fails closed instead of crossing student intervals', () => {
  const result = resolve('cam1', 10 * second, [selection(1, '*', 101, 9 * second)], 10 * second + 6 * 60 * second)
  assert.equal(result.mode, 'uncertain')
  if (result.mode === 'uncertain') assert.match(result.reason, /camera clock/)
})
