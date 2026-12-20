export const DEFAULT_WIRELESS_ASSIGNMENT_GRACE_MS = 30_000
export const WIRELESS_SELECTION_BOUNDARY_MARGIN_MS = 2_000
export const WIRELESS_FUTURE_CLOCK_SKEW_MS = 5_000
export const WIRELESS_MAX_TRANSFER_AGE_MS = 5 * 60 * 1000
export const WIRELESS_MAX_CAPTURE_AGE_MS = 24 * 60 * 60 * 1000

export interface WirelessStudentSelectionEvent {
  id: number
  cameraId: string
  studentId: number | null
  mode: 'selection' | 'qr'
  selectedAtMs: number
}

export type WirelessStudentSelectionDecision =
  | { mode: 'qr' }
  | { mode: 'selection'; studentId: number; event: WirelessStudentSelectionEvent }
  | { mode: 'pending'; reason: string }
  | { mode: 'uncertain'; reason: string }

export interface ResolveWirelessStudentSelectionInput {
  cameraId: string
  capturedAtMs: number | null
  receivedAtMs: number
  nowMs: number
  events: WirelessStudentSelectionEvent[]
  boundaryMarginMs?: number
  futureClockSkewMs?: number
  maxTransferAgeMs?: number
  maxCaptureAgeMs?: number
}

/**
 * Resolve a Wireless Spool portrait against saved student selections.
 * The wildcard interval represents the roster-wide active student; an
 * explicit camera interval overrides it. QR mode remains the default until a
 * photographer records a selection interval.
 */
export function resolveWirelessStudentSelection(
  input: ResolveWirelessStudentSelectionInput,
): WirelessStudentSelectionDecision {
  if (!Number.isFinite(input.capturedAtMs)) {
    return {
      mode: 'uncertain',
      reason: 'EXIF capture time is missing or unreadable; student assignment was not guessed.',
    }
  }
  const capturedAtMs = input.capturedAtMs as number
  const futureClockSkewMs = input.futureClockSkewMs ?? WIRELESS_FUTURE_CLOCK_SKEW_MS
  const maxTransferAgeMs = input.maxTransferAgeMs ?? WIRELESS_MAX_TRANSFER_AGE_MS
  const maxCaptureAgeMs = input.maxCaptureAgeMs ?? WIRELESS_MAX_CAPTURE_AGE_MS
  if (
    capturedAtMs > input.receivedAtMs + futureClockSkewMs
    || input.receivedAtMs - capturedAtMs > maxTransferAgeMs
    || input.nowMs - capturedAtMs > maxCaptureAgeMs
  ) {
    return {
      mode: 'uncertain',
      reason: 'Camera EXIF time is inconsistent with the Mac receive time; verify the camera clock.',
    }
  }

  const events = input.events
    .filter((event) =>
      event.cameraId === '*'
      || event.cameraId === input.cameraId)
    .filter((event) => Number.isFinite(event.selectedAtMs))
    .sort((left, right) =>
      left.selectedAtMs - right.selectedAtMs
      || Number(left.cameraId === input.cameraId) - Number(right.cameraId === input.cameraId)
      || left.id - right.id)
  const boundaryMarginMs = input.boundaryMarginMs ?? WIRELESS_SELECTION_BOUNDARY_MARGIN_MS
  const nearBoundary = events.find((event) =>
    Math.abs(capturedAtMs - event.selectedAtMs) <= boundaryMarginMs)
  if (nearBoundary) {
    return {
      mode: 'uncertain',
      reason: 'EXIF time falls within the student-selection change safety margin.',
    }
  }

  const activeEvent = events.filter((event) => event.selectedAtMs < capturedAtMs).at(-1)
  if (!activeEvent) {
    return events.some((event) => event.mode === 'selection')
      ? {
          mode: 'uncertain',
          reason: 'EXIF time is before the first recorded student-selection interval.',
        }
      : { mode: 'qr' }
  }
  if (activeEvent.mode === 'qr') return { mode: 'qr' }
  if (activeEvent.studentId === null) {
    return {
      mode: 'uncertain',
      reason: 'The saved selection interval no longer has a valid student; manual review is required.',
    }
  }
  return {
    mode: 'selection',
    studentId: activeEvent.studentId,
    event: activeEvent,
  }
}
