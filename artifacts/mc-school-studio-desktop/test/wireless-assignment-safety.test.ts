import assert from 'node:assert/strict'
import test from 'node:test'
import {
  decideWirelessPortraitAssignment,
  WIRELESS_LATE_QR_GRACE_MS,
  type WirelessTimelineMarker,
} from '../src/main/lib/wirelessAssignmentSafety.ts'

const second = 1_000

function marker(
  id: number,
  cameraId: string,
  studentId: number,
  capturedAtMs: number,
  receivedAtMs: number,
): WirelessTimelineMarker {
  return { id, cameraId, studentId, capturedAtMs, receivedAtMs }
}

test('a QR delivered ten seconds late holds portraits, then resolves by EXIF time', () => {
  const delayedMarker = marker(1, 'cam1', 11, 10 * second, 30 * second)
  const input = {
    cameraId: 'cam1',
    capturedAtMs: 15 * second,
    firstSeenAtMs: 20 * second,
    markers: [delayedMarker],
  }

  assert.equal(decideWirelessPortraitAssignment({ ...input, nowMs: 30 * second }).state, 'pending')
  const resolved = decideWirelessPortraitAssignment({
    ...input,
    nowMs: input.firstSeenAtMs + WIRELESS_LATE_QR_GRACE_MS,
  })
  assert.equal(resolved.state, 'assigned')
  if (resolved.state === 'assigned') assert.equal(resolved.marker.studentId, 11)
})

test('a late first-student QR leaves portraits between two markers with the correct student', () => {
  const markers = [
    marker(1, 'cam1', 11, 0, 60 * second),
    marker(2, 'cam1', 22, 20 * second, 30 * second),
  ]
  const firstPortrait = decideWirelessPortraitAssignment({
    cameraId: 'cam1',
    capturedAtMs: 10 * second,
    firstSeenAtMs: 5 * second,
    nowMs: 61 * second,
    markers,
  })
  const secondPortrait = decideWirelessPortraitAssignment({
    cameraId: 'cam1',
    capturedAtMs: 25 * second,
    firstSeenAtMs: 31 * second,
    nowMs: 61 * second,
    markers,
  })

  assert.equal(firstPortrait.state, 'assigned')
  if (firstPortrait.state === 'assigned') assert.equal(firstPortrait.marker.studentId, 11)
  assert.equal(secondPortrait.state, 'assigned')
  if (secondPortrait.state === 'assigned') assert.equal(secondPortrait.marker.studentId, 22)
})

test('portraits with no QR become uncertain instead of inheriting a guess', () => {
  const result = decideWirelessPortraitAssignment({
    cameraId: 'cam1',
    capturedAtMs: 10 * second,
    firstSeenAtMs: 10 * second,
    nowMs: 10 * second + WIRELESS_LATE_QR_GRACE_MS,
    markers: [],
  })
  assert.equal(result.state, 'uncertain')
  assert.match(result.reason, /No valid QR marker/)
})

test('a portrait without readable EXIF is immediately uncertain', () => {
  const result = decideWirelessPortraitAssignment({
    cameraId: 'cam1',
    capturedAtMs: null,
    firstSeenAtMs: 1,
    nowMs: 2,
    markers: [marker(1, 'cam1', 11, 0, 1)],
  })
  assert.equal(result.state, 'uncertain')
  assert.match(result.reason, /EXIF capture time/)
})

test('a different camera QR cannot assign this camera portrait', () => {
  const result = decideWirelessPortraitAssignment({
    cameraId: 'cam1',
    capturedAtMs: 10 * second,
    firstSeenAtMs: 10 * second,
    nowMs: 10 * second + WIRELESS_LATE_QR_GRACE_MS,
    markers: [marker(1, 'cam2', 22, 0, 1)],
  })
  assert.equal(result.state, 'uncertain')
})

test('camera clock skew beyond one day fails closed', () => {
  const result = decideWirelessPortraitAssignment({
    cameraId: 'cam1',
    capturedAtMs: 0,
    firstSeenAtMs: 2 * 24 * 60 * 60 * second,
    nowMs: 2 * 24 * 60 * 60 * second,
    markers: [marker(1, 'cam1', 11, -second, 1)],
  })
  assert.equal(result.state, 'uncertain')
  assert.match(result.reason, /Desktop clock/)
})
