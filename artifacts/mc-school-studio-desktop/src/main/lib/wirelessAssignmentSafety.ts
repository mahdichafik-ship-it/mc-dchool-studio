export const WIRELESS_LATE_QR_GRACE_MS = 30_000
export const WIRELESS_CAMERA_CLOCK_SKEW_LIMIT_MS = 24 * 60 * 60 * 1000

export interface WirelessTimelineMarker {
  id: number
  cameraId: string
  studentId: number
  capturedAtMs: number
  receivedAtMs: number
}

export interface WirelessPortraitAssignmentInput {
  cameraId: string
  capturedAtMs: number | null
  firstSeenAtMs: number
  nowMs: number
  markers: WirelessTimelineMarker[]
}

export type WirelessPortraitAssignmentDecision =
  | { state: 'pending'; reason: string; marker: null }
  | { state: 'uncertain'; reason: string; marker: null }
  | { state: 'assigned'; reason: string; marker: WirelessTimelineMarker }

/**
 * A portrait remains local and unassigned while a late Nikon QR transfer can
 * still arrive. Only markers from the same camera are considered. Captures
 * without a trustworthy EXIF time fail closed and require manual review.
 */
export function decideWirelessPortraitAssignment(
  input: WirelessPortraitAssignmentInput,
  graceMs = WIRELESS_LATE_QR_GRACE_MS,
): WirelessPortraitAssignmentDecision {
  if (!Number.isFinite(input.capturedAtMs)) {
    return {
      state: 'uncertain',
      reason: 'EXIF capture time is missing or unreadable; student assignment was not guessed.',
      marker: null,
    }
  }

  const capturedAtMs = input.capturedAtMs as number
  if (Math.abs(input.nowMs - capturedAtMs) > WIRELESS_CAMERA_CLOCK_SKEW_LIMIT_MS) {
    return {
      state: 'uncertain',
      reason: 'Camera time differs from the Desktop clock by more than 24 hours.',
      marker: null,
    }
  }

  const markers = input.markers
    .filter((marker) =>
      Number.isSafeInteger(marker.id)
      && marker.cameraId === input.cameraId
      && Number.isSafeInteger(marker.studentId)
      && Number.isFinite(marker.capturedAtMs)
      && marker.capturedAtMs <= capturedAtMs)
    .sort((left, right) =>
      left.capturedAtMs - right.capturedAtMs || left.id - right.id)
  const previousMarker = markers.at(-1)
  const ageMs = Math.max(0, input.nowMs - input.firstSeenAtMs)

  if (!previousMarker) {
    return ageMs >= graceMs
      ? {
          state: 'uncertain',
          reason: 'No valid QR marker arrived within the late-transfer safety window.',
          marker: null,
        }
      : {
          state: 'pending',
          reason: 'Waiting for a matching QR marker from this camera.',
          marker: null,
        }
  }

  const nextMarker = input.markers.some((marker) =>
    marker.cameraId === input.cameraId
    && Number.isFinite(marker.capturedAtMs)
    && marker.capturedAtMs > capturedAtMs)
  if (nextMarker || ageMs >= graceMs) {
    return {
      state: 'assigned',
      reason: nextMarker
        ? 'The portrait is between two camera QR markers.'
        : 'The late-QR safety window closed with a valid preceding camera marker.',
      marker: previousMarker,
    }
  }

  return {
    state: 'pending',
    reason: 'A QR marker was found; waiting for the late-transfer safety window to close.',
    marker: null,
  }
}
